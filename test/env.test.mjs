// bcup env import / env show (B-774, C-092): turn a plaintext .env into an entry's custom
// fields for bcup run --env, and show them again.
//
// What B-774 promises:
// - env import <entry> --input <file> [--create] [--replace]: the file is read with
//   bcup run's env-file rules. Each variable becomes a custom field. A missing entry needs
//   --create (exit 3 without; --create on an existing entry: exit 1). A variable the entry
//   already has with another value is refused (exit 1, naming it) unless --replace;
//   variables the file does not name are left alone. All or nothing, one save.
// - Refused (exit 2) before anything is saved: names of built-in fields (title, username,
//   password, URL, url, notes), bcup:// values (they belong in an env file for bcup run),
//   files over 1 MiB. A missing file: exit 3. A locked vault: exit 4.
// - No output shows a value; the text output says to delete the file. --json: vault,
//   entry, path, and the names added, replaced and unchanged.
// - env show <entry>: the variable names only. --reveal prints NAME=value lines that
//   bcup run --env-file reads back to the same values; a value with a line break cannot be
//   one line (exit 2: use --json). --json: { names } or, with --reveal, { variables }.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, groupAt, makeFixtureVault, readVaultFile, runCli, send, startDaemon, useTempHome } from "./helpers.mjs";

const home = useTempHome();

const PASSWORD = "env test password";
const WORK = path.join(home.home, "work.bcup");
const OTHER = path.join(home.home, "other.bcup");
const at = (name) => path.join(home.home, name);

const SECRETS = { old: "env-secret-old-2Lp", fresh: "env-secret-fresh-8Mv", keep: "env-secret-keep-4Qa", multi: "line one env-secret-7Hc\nline two" };

const cli = (args, options = {}) => runCli(args, { ...home.env, ...(options.env ?? {}) }, { cwd: home.home, ...options });

function assertNoSecret(text, label) {
    for (const value of Object.values(SECRETS)) assert.ok(!text.includes(value), `${label} shows a secret value`);
}

function writeEnv(name, text) {
    writeFileSync(at(name), text);
    return name;
}

async function entryProperties(titles) {
    const vault = await readVaultFile(WORK, PASSWORD);
    const group = groupAt(vault, titles.slice(0, -1));
    const entry = group?.getEntries().find((item) => item.getProperty("title") === titles[titles.length - 1]);
    return entry ? entry.getProperty() : null;
}

function extend(vault) {
    const dev = vault.createGroup("Dev");
    dev.createEntry("Existing").setProperty("username", "me").setProperty("API_KEY", SECRETS.old).setProperty("KEEP", SECRETS.keep);
    dev.createEntry("Multi").setProperty("CERT", SECRETS.multi).setProperty("PLAIN", "x");
    return {};
}

describe("bcup env (B-774)", () => {
    let daemon;

    before(async () => {
        await makeFixtureVault(WORK, PASSWORD, extend);
        await makeFixtureVault(OTHER, PASSWORD);
        daemon = await startDaemon(home);
        for (const [name, file] of [["work", WORK], ["other", OTHER]]) {
            const reply = await send(home, "add-vault", { initialise: false, masterPassword: PASSWORD, name, path: file, type: "file" });
            assert.equal(reply.status, "ok", reply.error);
            if (name === "other") assert.equal((await send(home, "lock-sources", { id: reply.payload.sourceID })).status, "ok");
        }
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("help lists env import and env show", async () => {
        const result = await cli(["help"]);
        assert.match(result.stdout, /^  env import /m);
        assert.match(result.stdout, /^  env show /m);
    });

    test("a shown line reads back to the same value", async () => {
        const { formatEnvLine } = await import(pathToFileURL(path.join(ROOT, "dist", "cli", "env.js")).href);
        const { parseEnvFile } = await import(pathToFileURL(path.join(ROOT, "dist", "cli", "run.js")).href);
        const values = ["plain", "", " lead", "trail ", '"quoted"', "'single", 'end"', "#hash", "a=b", "ünï ✓", "  ", '"'];
        const text = values.map((value, index) => formatEnvLine(`V${index}`, value)).join("\n");
        assert.deepEqual(parseEnvFile(text, "t").map((line) => line.value), values);
        assert.throws(() => formatEnvLine("X", "a\nb"), (err) => err.code === "usage" && /X/.test(err.message) && !/a\nb/.test(err.message));
    });

    describe("env import", () => {
        test("--create makes the entry; the fields are saved; no value is printed", async () => {
            writeEnv("new.env", "# app\nexport API_KEY=" + SECRETS.fresh + "\nDB_URL='postgres://x'\n\nEMPTY=\n");
            const result = await cli(["env", "import", "work/Dev/New", "--input", "new.env", "--create"]);
            assert.equal(result.code, 0, result.stderr);
            assertNoSecret(result.stdout + result.stderr, "import");
            assert.match(result.stdout + result.stderr, /delete/i);
            const props = await entryProperties(["Dev", "New"]);
            assert.equal(props.API_KEY, SECRETS.fresh);
            assert.equal(props.DB_URL, "postgres://x");
            assert.equal(props.EMPTY, "");
        });

        test("bcup run --env then gets them", async () => {
            const printenv = at("printenv.js");
            writeFileSync(printenv, "process.stdout.write(JSON.stringify({ API_KEY: process.env.API_KEY, DB_URL: process.env.DB_URL }))");
            const result = await cli(["run", "--env", "work/Dev/New", "--", "node", printenv]);
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(JSON.parse(result.stdout), { API_KEY: SECRETS.fresh, DB_URL: "postgres://x" });
        });

        test("a missing entry needs --create (3); --create on an existing one is refused (1)", async () => {
            writeEnv("one.env", "A=1\n");
            const missing = await cli(["env", "import", "work/Dev/Nope", "--input", "one.env"]);
            assert.equal(missing.code, 3);
            assert.equal(await entryProperties(["Dev", "Nope"]), null);
            const exists = await cli(["env", "import", "work/Dev/Existing", "--input", "one.env", "--create"]);
            assert.equal(exists.code, 1);
        });

        test("a different value is refused without --replace, and then nothing changes; --replace replaces only what the file names", async () => {
            writeEnv("clash.env", `API_KEY=${SECRETS.fresh}\nADDED=yes\n`);
            const refused = await cli(["env", "import", "work/Dev/Existing", "--input", "clash.env", "--json"]);
            assert.equal(refused.code, 1);
            assert.match(JSON.parse(refused.stdout).error.message, /API_KEY/);
            assertNoSecret(refused.stdout + refused.stderr, "the refusal");
            let props = await entryProperties(["Dev", "Existing"]);
            assert.equal(props.API_KEY, SECRETS.old);
            assert.equal(props.ADDED, undefined, "all or nothing");

            const replaced = await cli(["env", "import", "work/Dev/Existing", "--input", "clash.env", "--replace", "--json"]);
            assert.equal(replaced.code, 0, replaced.stderr);
            const body = JSON.parse(replaced.stdout);
            assert.deepEqual({ added: body.added, replaced: body.replaced, unchanged: body.unchanged }, { added: ["ADDED"], replaced: ["API_KEY"], unchanged: [] });
            assert.equal(body.entry.title, "Existing");
            assertNoSecret(replaced.stdout, "--json");
            props = await entryProperties(["Dev", "Existing"]);
            assert.equal(props.API_KEY, SECRETS.fresh);
            assert.equal(props.KEEP, SECRETS.keep, "a variable the file does not name is left alone");
            assert.equal(props.username, "me");

            const again = await cli(["env", "import", "work/Dev/Existing", "--input", "clash.env", "--json"]);
            assert.equal(again.code, 0, again.stderr);
            assert.deepEqual(JSON.parse(again.stdout).unchanged, ["API_KEY", "ADDED"]);
        });

        test("refused before saving: built-in field names, bcup:// values, a bad line, a big file (2); missing file (3); locked vault (4)", async () => {
            writeFileSync(at("big.env"), `A=${"x".repeat(1024 * 1024)}\n`);
            const cases = [
                [writeEnv("pw.env", "password=x\n"), 2],
                [writeEnv("title.env", "title=x\n"), 2],
                [writeEnv("url.env", "URL=x\n"), 2],
                [writeEnv("ref.env", "OK=1\nREF=bcup://work/Dev/Existing/KEEP\n"), 2, /ref\.env:2\b/],
                [writeEnv("bad.env", "OK=1\nnot a line\n"), 2, /bad\.env:2\b/],
                ["big.env", 2],
                ["missing.env", 3]
            ];
            for (const [file, code, message] of cases) {
                const result = await cli(["env", "import", "work/Dev/Existing", "--input", file]);
                assert.equal(result.code, code, `${file}: ${result.stderr}`);
                if (message) assert.match(result.stderr, message);
            }
            const props = await entryProperties(["Dev", "Existing"]);
            assert.equal(props.password, undefined);
            assert.equal(props.OK, undefined);
            const locked = await cli(["env", "import", "other/Email/GitHub", "--input", writeEnv("l.env", "A=1\n")]);
            assert.equal(locked.code, 4);
        });

        test("usage: no --input", async () => {
            const result = await cli(["env", "import", "work/Dev/Existing"]);
            assert.equal(result.code, 2);
        });
    });

    describe("env show", () => {
        test("names only by default", async () => {
            const result = await cli(["env", "show", "work/Dev/Existing"]);
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(result.stdout.trim().split(/\r?\n/), ["API_KEY", "KEEP", "ADDED"]);
            const json = await cli(["env", "show", "work/Dev/Existing", "--json"]);
            const body = JSON.parse(json.stdout);
            assert.deepEqual(body.names, ["API_KEY", "KEEP", "ADDED"]);
            assert.equal(body.variables, undefined);
            assertNoSecret(result.stdout + json.stdout, "env show");
        });

        test("--reveal prints lines bcup run --env-file reads back", async () => {
            const result = await cli(["env", "show", "work/Dev/Existing", "--reveal"]);
            assert.equal(result.code, 0, result.stderr);
            writeFileSync(at("roundtrip.env"), result.stdout);
            const printenv = at("printall.js");
            writeFileSync(printenv, "process.stdout.write(JSON.stringify([process.env.API_KEY, process.env.KEEP, process.env.ADDED]))");
            const run = await cli(["run", "--env-file", "roundtrip.env", "--", "node", printenv]);
            assert.equal(run.code, 0, run.stderr);
            assert.deepEqual(JSON.parse(run.stdout), [SECRETS.fresh, SECRETS.keep, "yes"]);
            const json = await cli(["env", "show", "work/Dev/Existing", "--reveal", "--json"]);
            assert.deepEqual(JSON.parse(json.stdout).variables, { API_KEY: SECRETS.fresh, KEEP: SECRETS.keep, ADDED: "yes" });
        });

        test("a value with a line break: exit 2 as text, fine as --json", async () => {
            const text = await cli(["env", "show", "work/Dev/Multi", "--reveal"]);
            assert.equal(text.code, 2);
            assert.match(text.stderr, /CERT/);
            assertNoSecret(text.stdout + text.stderr, "the refusal");
            const json = await cli(["env", "show", "work/Dev/Multi", "--reveal", "--json"]);
            assert.equal(json.code, 0, json.stderr);
            assert.equal(JSON.parse(json.stdout).variables.CERT, SECRETS.multi);
        });

        test("a missing entry (3), a locked vault (4)", async () => {
            assert.equal((await cli(["env", "show", "work/Dev/Nope"])).code, 3);
            assert.equal((await cli(["env", "show", "other/Email/GitHub"])).code, 4);
        });
    });
});
