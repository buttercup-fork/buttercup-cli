// The command line, step 3d (C-058): export and import.
//
// What 3d promises:
// - export [vault] --output <file>: Buttercup CSV (the exporter fork). The file is
//   created new, mode 0600, never through a symlink; an existing path is refused
//   (exit 1, code exists) unless --force, which replaces it with a new file and never
//   writes through a link or into anything but a regular file. No --output, or
//   --output -: exit 2 (an export is never printed). A warning goes to stderr: the
//   file holds every password in plain text. Cells a spreadsheet would run as a
//   formula are escaped (B-678).
// - import [vault] --input <file> --format <name>: through the importer fork. Formats:
//   bitwarden, buttercup-csv, csv, keepass-xml, keepassxc-csv, keeper, lastpass,
//   1password-1pif, 1password-1pux. What is imported goes into a new root group,
//   --group <title> or "Import (<format>, <YYYY-MM-DD>)", so nothing mixes with what
//   is there and titles stay unambiguous; an existing group of that title: exit 1.
//   A file that cannot be read as that format: exit 1, the vault unchanged.
// - Both need an unlocked vault (exit 4), take --json, and print no secret.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { groupAt, makeFixtureVault, readVaultFile, runCli, send, startDaemon, useTempHome } from "./helpers.mjs";

const home = useTempHome();

const PASSWORD = "transfer test password";
const PASSWORD_IN = `${PASSWORD}\n`;
const WORK = path.join(home.home, "work.bcup");
const COPY = path.join(home.home, "copy.bcup");
const FORMULA = "=HYPERLINK(\"https://evil.example\",\"x\")";
const posix = process.platform !== "win32";

const cli = (args, options = {}) => runCli(args, home.env, { cwd: home.home, ...options });
const at = (name) => path.join(home.home, name);
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

function json(result) {
    try {
        return JSON.parse(result.stdout);
    } catch {
        assert.fail(`not JSON (exit ${result.code}): ${result.stdout}${result.stderr}`);
    }
}

function ok(result, label = "") {
    assert.equal(result.code, 0, `${label} exit ${result.code}: ${result.stdout}${result.stderr}`);
    return result;
}

function today() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function extend(vault) {
    const general = vault.getGroups().find((group) => group.getTitle() === "General");
    general.createEntry("Formula").setProperty("username", "calc").setProperty("password", FORMULA);
    return {};
}

describe("export and import (3d)", () => {
    let daemon;
    let fixture;
    let workID;

    before(async () => {
        fixture = await makeFixtureVault(WORK, PASSWORD, extend);
        daemon = await startDaemon(home);
        const reply = await send(home, "add-vault", { initialise: false, masterPassword: PASSWORD, name: "work", path: WORK, type: "file" });
        assert.equal(reply.status, "ok", reply.error);
        workID = reply.payload.sourceID;
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("help lists export and import", async () => {
        const result = ok(await cli(["help"]));
        for (const command of ["export", "import"]) assert.match(result.stdout, new RegExp(`^  ${command} `, "m"), `help lacks "${command}"`);
    });

    describe("export", () => {
        test("writes Buttercup CSV to a new file, warns, prints no secret", async () => {
            const result = ok(await cli(["export", "--output", "out.csv", "--json"]));
            const out = json(result);
            assert.equal(out.version, 1);
            assert.deepEqual(out.vault, { id: workID, name: "work" });
            assert.equal(out.output, at("out.csv"));
            const csv = readFileSync(at("out.csv"), "utf8");
            assert.match(csv, /^﻿?!type,/);
            assert.ok(csv.includes(fixture.secrets.password), "the export lacks the password");
            assert.match(result.stderr, /plain text/i);
            for (const value of Object.values(fixture.secrets)) {
                assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value), "printed a secret");
            }
        });

        test("the file is readable by the owner only (0600)", { skip: !posix && "POSIX modes" }, async () => {
            assert.equal(statSync(at("out.csv")).mode & 0o777, 0o600);
        });

        // todo until release day (B-709): the exporter fix is on Forgejo only (AD-7), the
        // lock has GitHub's 837aa28 without it. Then the todo goes and this must pass.
        test("escapes cells a spreadsheet would run as a formula (B-678)", { todo: "B-709: exporter 85472a1 lands on release day" }, async () => {
            const csv = readFileSync(at("out.csv"), "utf8");
            assert.ok(csv.includes(`'${FORMULA}`.replaceAll('"', '""')), "the formula cell is not escaped");
        });

        test("an existing file is refused (exit 1) and left alone; --force replaces it", async () => {
            writeFileSync(at("keep.csv"), "precious");
            const refused = await cli(["export", "--output", "keep.csv", "--json"]);
            assert.equal(refused.code, 1);
            assert.equal(json(refused).error.code, "exists");
            assert.equal(readFileSync(at("keep.csv"), "utf8"), "precious");
            ok(await cli(["export", "--output", "keep.csv", "--force"]));
            assert.match(readFileSync(at("keep.csv"), "utf8"), /^﻿?!type,/);
            if (posix) assert.equal(statSync(at("keep.csv")).mode & 0o777, 0o600);
        });

        test("never writes through a symlink", { skip: !posix && "symlinks need rights on Windows" }, async () => {
            writeFileSync(at("victim.txt"), "do not touch");
            symlinkSync(at("victim.txt"), at("link.csv"));
            assert.equal((await cli(["export", "--output", "link.csv"])).code, 1);
            ok(await cli(["export", "--output", "link.csv", "--force"]));
            assert.equal(readFileSync(at("victim.txt"), "utf8"), "do not touch");
            assert.equal(lstatSync(at("link.csv")).isSymbolicLink(), false);
        });

        test("only into a regular file: a device is refused even with --force", { skip: !posix && "no /dev/null" }, async () => {
            const result = await cli(["export", "--output", "/dev/null", "--force"]);
            assert.equal(result.code, 2);
            assert.match(result.stderr, /regular file/);
        });

        test("no --output, or --output -: exit 2, nothing printed", async () => {
            for (const args of [["export"], ["export", "--output", "-"]]) {
                const result = await cli(args);
                assert.equal(result.code, 2, args.join(" "));
                assert.match(result.stderr, /--output/);
                assert.ok(!result.stdout.includes(fixture.secrets.password));
            }
        });
    });

    describe("import", () => {
        test("csv into a new root group named after the format and date", async () => {
            writeFileSync(at("plain.csv"), "name,url,username,password\nForum,https://forum.example,fan,forum-pass\n");
            const result = ok(await cli(["import", "--input", "plain.csv", "--format", "csv", "--json"]));
            const out = json(result);
            const title = `Import (csv, ${today()})`;
            assert.equal(out.group.title, title);
            assert.equal(out.path, `work/${title}`);
            assert.deepEqual(out.imported, { groups: 1, entries: 1 });
            assert.ok(!result.stdout.includes("forum-pass") && !result.stderr.includes("forum-pass"));
            const group = groupAt(await readVaultFile(WORK, PASSWORD), [title, "plain"]);
            assert.ok(group, "no imported group in the saved vault");
            const [entry] = group.getEntries();
            assert.equal(entry.getProperty("title"), "Forum");
            assert.equal(entry.getProperty("password"), "forum-pass");
            assert.equal(entry.getProperty("URL"), "https://forum.example");
        });

        test("the same default group again: exit 1 (exists), --group picks another", async () => {
            const again = await cli(["import", "--input", "plain.csv", "--format", "csv", "--json"]);
            assert.equal(again.code, 1);
            assert.equal(json(again).error.code, "exists");
            assert.match(json(again).error.message, /--group/);
            ok(await cli(["import", "--input", "plain.csv", "--format", "csv", "--group", "Second CSV"]));
            assert.ok(groupAt(await readVaultFile(WORK, PASSWORD), ["Second CSV", "plain"]));
        });

        test("bitwarden, with its folders", async () => {
            writeFileSync(
                at("bw.json"),
                JSON.stringify({
                    folders: [{ id: "f1", name: "Shopping" }],
                    items: [{ folderId: "f1", name: "Shop", login: { username: "buyer", password: "shop-pass", uris: [{ uri: "https://shop.example" }] } }]
                })
            );
            const out = json(ok(await cli(["import", "--input", "bw.json", "--format", "bitwarden", "--group", "From Bitwarden", "--json"])));
            assert.equal(out.imported.entries, 1);
            const vault = await readVaultFile(WORK, PASSWORD);
            const shop = groupAt(vault, ["From Bitwarden", "Shopping"])?.getEntries().find((entry) => entry.getProperty("title") === "Shop");
            assert.ok(shop, "Shop not imported into its folder");
            assert.equal(shop.getProperty("password"), "shop-pass");
            assert.equal(shop.getProperty("username"), "buyer");
        });

        async function importLinks(into) {
            const { Entry, Vault, init } = await import("buttercup");
            const { exportVaultToCSV } = await import("@buttercup/exporter");
            init();
            const source = Vault.createWithDefaults();
            const group = source.createGroup("Linked");
            const target = group.createEntry("Target").setProperty("password", "target-pass");
            group.createEntry("Linker").linkProperty("password", target);
            group
                .createEntry("Outside")
                .setAttribute(`${Entry.Attributes.PropertyLinkPrefix}password`, `${fixture.githubID}:password`)
                .setAttribute(Entry.Attributes.LoginEntry, `${fixture.githubID}:GitHub`);
            writeFileSync(at("links.csv"), await exportVaultToCSV(source));
            ok(await cli(["import", "--input", "links.csv", "--format", "buttercup-csv", "--group", into]));
            const linked = groupAt(await readVaultFile(WORK, PASSWORD), [into, "Linked"]);
            return (title) => linked.getEntries().find((entry) => entry.getProperty("title") === title);
        }

        test("links to entries outside the file are dropped (B-681)", async () => {
            const byTitle = await importLinks("Links");
            assert.equal(byTitle("Outside").getPropertyLink("password"), null, "a link to an entry outside the file was kept");
            assert.equal(byTitle("Outside").getLoginEntryLink(), null, "a login link to an entry outside the file was kept");
        });

        // The locked importer (4e6b7f2) drops the file's entry ids, so links inside the
        // file cannot be matched until its B-681 fix lands on release day (B-709); until
        // then they are dropped too
        test("links inside the file are kept, moved to the new entries", { todo: "B-709: importer 13ff6dc lands on release day" }, async () => {
            const byTitle = await importLinks("Links inside");
            assert.equal(byTitle("Linker").getPropertyLink("password")?.entryID, byTitle("Target").id, "the link inside the file was not remapped");
        });

        test("a file that is not that format: exit 1, the vault file unchanged, none of its contents printed (B-675)", async () => {
            // JSON.parse and the CSV parser quote the input in their messages
            const secret = "LEAKED-FROM-FILE-7731";
            const before = sha256(WORK);
            for (const [file, format, content] of [
                ["broken.json", "bitwarden", `${secret} is not json`],
                ["broken.csv", "csv", `name,password\n"${secret}" x,"unclosed\n`]
            ]) {
                writeFileSync(at(file), content);
                for (const extra of [[], ["--json"]]) {
                    const result = await cli(["import", "--input", file, "--format", format, "--group", "Broken", ...extra]);
                    assert.equal(result.code, 1, `${format}: ${result.stdout}${result.stderr}`);
                    assert.match(result.stdout + result.stderr, /could not read/i);
                    assert.ok(!(result.stdout + result.stderr).includes(secret), `${format}: printed the file's contents`);
                }
            }
            assert.equal(sha256(WORK), before);
        });

        test("a file over 50 MiB is refused before it is parsed (B-677)", async () => {
            writeFileSync(at("huge.1pux"), Buffer.alloc(50 * 1024 * 1024 + 1));
            const before = sha256(WORK);
            const result = await cli(["import", "--input", "huge.1pux", "--format", "1password-1pux", "--group", "Huge"]);
            assert.equal(result.code, 1);
            assert.match(result.stderr, /too large/i);
            assert.equal(sha256(WORK), before);
        });

        test("no --format, an unknown format: exit 2 naming the formats; a missing file: exit 3", async () => {
            const none = await cli(["import", "--input", "plain.csv"]);
            assert.equal(none.code, 2);
            const unknown = await cli(["import", "--input", "plain.csv", "--format", "excel"]);
            assert.equal(unknown.code, 2);
            for (const format of ["bitwarden", "buttercup-csv", "keepass-xml", "1password-1pux"]) assert.match(unknown.stderr, new RegExp(format));
            assert.equal((await cli(["import", "--input", "nope.csv", "--format", "csv", "--group", "Nope"])).code, 3);
            assert.equal((await cli(["import", "--format", "csv"])).code, 2);
        });
    });

    describe("round trip", () => {
        test("export, then import as buttercup-csv into another vault: the same values", async () => {
            ok(await cli(["vault", "add", COPY, "--create", "--name", "copy", "--password-stdin"], { input: PASSWORD_IN }));
            ok(await cli(["export", "work", "--output", "round.csv"]));
            ok(await cli(["import", "copy", "--input", "round.csv", "--format", "buttercup-csv", "--group", "Restored"]));
            const vault = await readVaultFile(COPY, PASSWORD);
            const github = groupAt(vault, ["Restored", "Email"])?.getEntries().find((entry) => entry.getProperty("title") === "GitHub");
            assert.ok(github, "GitHub not restored");
            assert.equal(github.getProperty("password"), fixture.secrets.password);
            assert.equal(github.getProperty("notes"), fixture.secrets.notes);
            assert.equal(github.getProperty("otp"), fixture.secrets.otp);
            const formula = groupAt(vault, ["Restored", "General"])?.getEntries().find((entry) => entry.getProperty("title") === "Formula");
            assert.equal(formula?.getProperty("password"), FORMULA, "the formula value did not survive the round trip");
        });

        test("with two vaults, export and import need the vault (exit 2)", async () => {
            const exported = await cli(["export", "--output", "two.csv"]);
            assert.equal(exported.code, 2);
            assert.match(exported.stderr, /Several vaults/);
            assert.equal(existsSync(at("two.csv")), false);
            const imported = await cli(["import", "--input", "plain.csv", "--format", "csv", "--group", "Two"]);
            assert.equal(imported.code, 2);
            assert.match(imported.stderr, /Several vaults/);
        });

        test("a locked vault: exit 4, no file written, nothing imported", async () => {
            ok(await cli(["lock", "work"]));
            assert.equal((await cli(["export", "work", "--output", "locked.csv"])).code, 4);
            assert.equal(existsSync(at("locked.csv")), false);
            assert.equal((await cli(["import", "work", "--input", "plain.csv", "--format", "csv", "--group", "Locked"])).code, 4);
        });
    });
});
