// The command line, step 3a (C-058). The daemon is started by the test; vaults are
// set up through the daemon protocol, so these checks need no prompt.
//
// What 3a promises:
// - Commands: status, list [path], unlock [vault], lock [vault | --all],
//   vault add <file> [--name] [--create], vault list, vault remove <vault>,
//   daemon stop, help. Old names (list vaults, add vault, shutdown, --index) are gone.
// - Entries and groups are named by path "Vault/Group/Sub"; the vault part may be left
//   out when there is only one vault. No match: exit 3; several: exit 5 with their ids.
// - Secrets never come from arguments: --password-stdin, or a prompt on a terminal.
//   Without a terminal and without --password-stdin: exit 2, no hang.
// - list sends and prints no secret values (password, notes, OTP).
// - Exit codes: 0 ok, 1 error, 2 usage, 3 not found, 4 locked, 5 ambiguous.
// - --json: { version: 1, ... } on stdout; an error as { version: 1, error: { code,
//   message } } on stdout with the exit code. Text errors go to stderr.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT, makeFixtureVault, readDaemonFile, runCli, send, startDaemon, useTempHome } from "./helpers.mjs";

const home = useTempHome();
const { version } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

const PASSWORD = "commands test password";
const WORK = path.join(home.home, "work.bcup");
const PASSWORD_IN = `${PASSWORD}\n`;

const cli = (args, options) => runCli(args, home.env, { cwd: home.home, ...options });

function json(result) {
    try {
        return JSON.parse(result.stdout);
    } catch {
        assert.fail(`not JSON (exit ${result.code}): ${result.stdout}${result.stderr}`);
    }
}

function sha256(file) {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
}

describe("command line (3a)", () => {
    let daemon;
    let fixture;
    let workID;

    before(async () => {
        fixture = await makeFixtureVault(WORK, PASSWORD);
        daemon = await startDaemon(home);
        const reply = await send(home, "add-vault", {
            initialise: false,
            masterPassword: PASSWORD,
            name: "work",
            path: WORK,
            type: "file"
        });
        assert.equal(reply.status, "ok", reply.error);
        workID = reply.payload.sourceID;
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("--version prints the package version", async () => {
        const result = await cli(["--version"]);
        assert.equal(result.code, 0);
        assert.equal(result.stdout.trim(), version);
    });

    test("--help and help list the 3a commands", async () => {
        for (const args of [["--help"], ["help"]]) {
            const result = await cli(args);
            assert.equal(result.code, 0, result.stderr);
            assert.match(result.stdout, /Usage: bcup <command>/);
            for (const command of ["status", "list", "unlock", "lock", "vault add", "vault list", "vault remove", "daemon stop"]) {
                assert.ok(result.stdout.includes(command), `help lacks "${command}"`);
            }
        }
    });

    test("an unknown command: usage on stderr, exit 2 (B-331)", async () => {
        const result = await cli(["frobnicate"]);
        assert.equal(result.code, 2);
        assert.match(result.stderr, /Unknown command: frobnicate/);
        assert.match(result.stderr, /Usage: bcup/);
        const file = await cli(["/some/vault.bcup"]);
        assert.equal(file.code, 2, "bcup <file> (the removed 2018 mode)");
    });

    test("an unknown option, and a password as an argument, are usage errors", async () => {
        const unknown = await cli(["vault", "list", "--frob"]);
        assert.equal(unknown.code, 2);
        assert.match(unknown.stderr, /Unknown option.*frob/i);
        const password = await cli(["unlock", "work", "--password", PASSWORD]);
        assert.equal(password.code, 2);
    });

    test("old command names are gone", async () => {
        for (const args of [["list", "vaults"], ["add", "vault"], ["shutdown"], ["lock", "--index", "0"]]) {
            const result = await cli(args);
            assert.equal(result.code, args[0] === "list" ? 3 : 2, `bcup ${args.join(" ")}: ${result.stdout}${result.stderr}`);
        }
    });

    test("status --json", async () => {
        const status = json(await cli(["status", "--json"]));
        assert.equal(status.version, 1);
        assert.equal(status.daemon.running, true);
        assert.deepEqual(status.vaults.map((vault) => [vault.name, vault.status]), [["work", "unlocked"]]);
    });

    test("vault list --json", async () => {
        const result = await cli(["vault", "list", "--json"]);
        assert.equal(result.code, 0, result.stderr);
        const { version: v, vaults } = json(result);
        assert.equal(v, 1);
        assert.equal(vaults.length, 1);
        assert.deepEqual(
            { id: vaults[0].id, name: vaults[0].name, status: vaults[0].status, type: vaults[0].type },
            { id: workID, name: "work", status: "unlocked", type: "file" }
        );
    });

    test("list with one vault shows its groups and entries, never a secret", async () => {
        const text = await cli(["list"]);
        assert.equal(text.code, 0, text.stderr);
        for (const title of ["General", "Trash", "Email", "GitHub"]) assert.ok(text.stdout.includes(title), `no ${title}`);
        const result = await cli(["list", "--json"]);
        const tree = json(result);
        assert.equal(tree.version, 1);
        assert.equal(tree.vault.name, "work");
        assert.deepEqual(tree.groups.map((group) => group.title).sort(), ["Dup", "Dup", "Email", "General", "Trash"]);
        const email = tree.groups.find((group) => group.title === "Email");
        assert.deepEqual(email.entries.map((entry) => [entry.title, entry.username, entry.url]), [["GitHub", "octo", "https://github.com"]]);
        for (const output of [text.stdout, result.stdout]) {
            for (const [name, value] of Object.entries(fixture.secrets)) {
                assert.ok(!output.includes(value), `list printed the ${name}`);
            }
        }
    });

    test("list <vault>/<group> by path", async () => {
        const result = await cli(["list", "work/Email", "--json"]);
        assert.equal(result.code, 0, result.stderr);
        const tree = json(result);
        assert.equal(tree.group.id, fixture.emailID);
        assert.deepEqual(tree.entries.map((entry) => entry.title), ["GitHub"]);
        const short = json(await cli(["list", "Email", "--json"]));
        assert.equal(short.group.id, fixture.emailID, "vault part left out with one vault");
    });

    test("a path that matches nothing: exit 3, and the JSON error shape", async () => {
        const text = await cli(["list", "work/Nope"]);
        assert.equal(text.code, 3);
        assert.match(text.stderr, /Nope/);
        const result = await cli(["list", "work/Nope", "--json"]);
        assert.equal(result.code, 3);
        const { version: v, error } = json(result);
        assert.equal(v, 1);
        assert.equal(error.code, "not_found");
        assert.match(error.message, /Nope/);
    });

    test("a path that matches two groups: exit 5, listing both ids", async () => {
        const result = await cli(["list", "work/Dup"]);
        assert.equal(result.code, 5);
        for (const id of fixture.dupIDs) assert.ok(result.stderr.includes(id), `no ${id} in: ${result.stderr}`);
    });

    test("lock <vault>, then list is refused with exit 4", async () => {
        const lock = await cli(["lock", "work"]);
        assert.equal(lock.code, 0, lock.stderr);
        const list = await cli(["list", "work"]);
        assert.equal(list.code, 4);
        assert.match(list.stderr, /locked/i);
    });

    test("unlock without a terminal needs --password-stdin (exit 2, no hang)", async () => {
        const result = await cli(["unlock", "work"], { timeoutMs: 10000 });
        assert.equal(result.code, 2);
        assert.match(result.stderr, /--password-stdin/);
    });

    test("unlock --password-stdin: a wrong password fails, the right one unlocks", async () => {
        const wrong = await cli(["unlock", "work", "--password-stdin"], { input: "wrong-typed-password\n" });
        assert.equal(wrong.code, 1);
        assert.equal(wrong.stderr.trim(), "bcup: Wrong master password for work");
        const right = await cli(["unlock", "work", "--password-stdin", "--json"], { input: PASSWORD_IN });
        assert.equal(right.code, 0, right.stderr);
        assert.equal(json(right).vault.status, "unlocked");
    });

    test("vault add <relative file> --create resolves the path from the working folder (B-701)", async () => {
        const result = await cli(["vault", "add", "second.bcup", "--create", "--name", "second", "--password-stdin", "--json"], { input: PASSWORD_IN });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        const { vault } = json(result);
        assert.equal(vault.name, "second");
        assert.equal(vault.status, "unlocked");
        assert.ok(existsSync(path.join(home.home, "second.bcup")), "second.bcup not created in the working folder");
    });

    test("vault add of an existing file with a wrong password says so, and the vault is not added (B-909)", async () => {
        const result = await cli(["vault", "add", WORK, "--name", "again", "--password-stdin"], { input: "wrong-typed-password\n" });
        assert.equal(result.code, 1);
        assert.equal(result.stderr.trim(), `bcup: Could not open ${WORK}: wrong master password, or the file is damaged`);
        const list = json(await cli(["vault", "list", "--json"]));
        assert.ok(!list.vaults.some((vault) => vault.name === "again"));
    });

    test("a file that is no vault is not called a wrong password (B-909)", async () => {
        const file = path.join(home.home, "not-a-vault.bcup");
        writeFileSync(file, "just some text");
        const result = await cli(["vault", "add", file, "--password-stdin"], { input: PASSWORD_IN });
        assert.equal(result.code, 1);
        assert.doesNotMatch(result.stderr, /master password/);
    });

    test("vault add --create refuses an existing file and leaves it alone", async () => {
        const before = sha256(WORK);
        const result = await cli(["vault", "add", WORK, "--create", "--name", "clobber", "--password-stdin"], { input: "other password\n" });
        assert.equal(result.code, 1);
        assert.match(result.stderr, /exists/);
        assert.equal(sha256(WORK), before, "the existing vault file was changed");
        const names = json(await cli(["vault", "list", "--json"])).vaults.map((vault) => vault.name);
        assert.ok(!names.includes("clobber"));
    });

    test("vault add without --create: a missing file is exit 3", async () => {
        const result = await cli(["vault", "add", "missing.bcup", "--password-stdin"], { input: PASSWORD_IN });
        assert.equal(result.code, 3);
    });

    test("vault add refuses a duplicate name (1) and a name with '/' (2)", async () => {
        const duplicate = await cli(["vault", "add", WORK, "--name", "work", "--password-stdin"], { input: PASSWORD_IN });
        assert.equal(duplicate.code, 1);
        assert.match(duplicate.stderr, /already/);
        const slash = await cli(["vault", "add", "third.bcup", "--create", "--name", "a/b", "--password-stdin"], { input: PASSWORD_IN });
        assert.equal(slash.code, 2);
    });

    test("with two vaults, list needs the vault (exit 2)", async () => {
        const result = await cli(["list"]);
        assert.equal(result.code, 2);
        assert.match(result.stderr, /work/);
        assert.match(result.stderr, /second/);
    });

    test("vault remove <vault> forgets it but keeps the file", async () => {
        const result = await cli(["vault", "remove", "second", "--json"]);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(json(result).removed.name, "second");
        assert.ok(existsSync(path.join(home.home, "second.bcup")));
        const unknown = await cli(["vault", "remove", "second"]);
        assert.equal(unknown.code, 3);
    });

    test("lock --all", async () => {
        const result = await cli(["lock", "--all", "--json"]);
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(json(result).locked.map((vault) => vault.name), ["work"]);
        const status = json(await cli(["status", "--json"]));
        assert.equal(status.vaults[0].status, "locked");
    });

    test("daemon stop stops the daemon; status then says it is not running", async () => {
        const result = await cli(["daemon", "stop"]);
        assert.equal(result.code, 0, result.stderr);
        await daemon.waitExit(5000);
        assert.equal(readDaemonFile(home), null);
        const status = json(await cli(["status", "--json"]));
        assert.equal(status.daemon.running, false);
        assert.equal(status.vaults, null);
    });
});
