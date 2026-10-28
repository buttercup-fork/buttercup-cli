// The command line, step 3c (C-058): creating, editing, moving and deleting entries
// and groups. Every check of a change reads the vault file with core directly, so it
// proves what reached the disk, not what the daemon holds in memory.
//
// What 3c promises:
// - entry add <Vault/Group/Title> [--username u] [--url u], with the password from
//   --password-stdin (first line), --generate [--length n] [--no-symbols], or a hidden
//   prompt on a terminal (asked twice). None of them and no terminal: exit 2.
// - entry edit <entry> [--title t] [--username u] [--url u]: values that are not secret.
// - entry set <entry> <field> [--stdin | --generate]: any field, value never from an
//   argument. --stdin reads all of stdin (notes can span lines) less one final newline.
//   entry unset <entry> <field> removes one. The title is changed with entry edit only.
// - entry move <entry> <Vault/Group>: within the same vault; Trash is not a target.
// - entry delete <entry>: to Trash. --permanent deletes for good and needs --yes
//   (or a yes on a terminal); an entry already in Trash needs --permanent.
// - group add <Vault/Group/.../New>, group rename <group> <title>,
//   group move <group> <Vault | Vault/Group>, group delete <group> [--permanent --yes]:
//   the same rules. Trash itself cannot be renamed, moved or deleted, and nothing is
//   created inside it.
// - A title that already exists in the target group: exit 1, code exists (paths would
//   become ambiguous). Entries and groups can be named by --id instead of a path.
// - No value of a secret is ever printed or sent back by the daemon.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { groupAt, makeFixtureVault, readVaultFile, runCli, send, startDaemon, useTempHome } from "./helpers.mjs";

const home = useTempHome();

const PASSWORD = "edit test password";
const PASSWORD_IN = `${PASSWORD}\n`;
const WORK = path.join(home.home, "work.bcup");
const HOMEVAULT = path.join(home.home, "home.bcup");

const cli = (args, options = {}) => runCli(args, home.env, { cwd: home.home, ...options });
const saved = () => readVaultFile(WORK, PASSWORD);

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

/** The one entry with this title in the group at these titles, from the saved file */
async function savedEntry(groupTitles, title) {
    const group = groupAt(await saved(), groupTitles);
    assert.ok(group, `no group ${groupTitles.join("/")} in the saved vault`);
    const matches = group.getEntries().filter((entry) => entry.getProperty("title") === title);
    return matches.length === 1 ? matches[0] : null;
}

function noLeak(result, values) {
    for (const value of values) {
        assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value), `printed a secret: ${value}`);
    }
}

function extend(vault) {
    const general = vault.getGroups().find((group) => group.getTitle() === "General");
    const ids = {};
    for (const title of ["EditMe", "MoveMe", "DeleteMe", "GoneNow", "Clash"]) {
        ids[title] = general.createEntry(title).setProperty("username", title.toLowerCase()).setProperty("password", `${title}-pass`).id;
    }
    const email = vault.getGroups().find((group) => group.getTitle() === "Email");
    email.createEntry("Clash");
    return { ids, generalID: general.id };
}

describe("editing (3c)", () => {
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

    test("help lists the 3c commands", async () => {
        const result = ok(await cli(["help"]));
        for (const command of ["entry add", "entry edit", "entry set", "entry unset", "entry move", "entry delete", "group add", "group rename", "group move", "group delete"]) {
            assert.match(result.stdout, new RegExp(`^  ${command} `, "m"), `help lacks "${command}"`);
        }
    });

    describe("entry add", () => {
        test("--password-stdin, --username, --url: saved to the file, nothing secret printed", async () => {
            const result = ok(await cli(["entry", "add", "Email/Bank", "--username", "me", "--url", "https://bank.example", "--password-stdin", "--json"], { input: "bank-secret\n" }));
            const out = json(result);
            assert.equal(out.version, 1);
            assert.equal(out.path, "work/Email/Bank");
            assert.deepEqual(out.vault, { id: workID, name: "work" });
            assert.equal(out.entry.title, "Bank");
            noLeak(result, ["bank-secret"]);
            const entry = await savedEntry(["Email"], "Bank");
            assert.ok(entry, "Bank not in the saved file");
            assert.equal(entry.id, out.entry.id);
            assert.equal(entry.getProperty("password"), "bank-secret");
            assert.equal(entry.getProperty("username"), "me");
            assert.equal(entry.getProperty("URL"), "https://bank.example");
        });

        test("--generate --length: a generated password, saved and never printed", async () => {
            const result = ok(await cli(["entry", "add", "Email/Generated", "--generate", "--length", "20", "--json"]));
            const entry = await savedEntry(["Email"], "Generated");
            const password = entry.getProperty("password");
            assert.equal(password.length, 20);
            noLeak(result, [password]);
        });

        test("no password source and no terminal: exit 2; two sources: exit 2", async () => {
            const none = await cli(["entry", "add", "Email/NoPass"], { timeoutMs: 10000 });
            assert.equal(none.code, 2);
            assert.match(none.stderr, /--generate/);
            const both = await cli(["entry", "add", "Email/Both", "--generate", "--password-stdin"], { input: "x\n" });
            assert.equal(both.code, 2);
            assert.match(both.stderr, /only one/i);
            assert.equal(await savedEntry(["Email"], "NoPass"), null);
            assert.equal(await savedEntry(["Email"], "Both"), null);
        });

        test("a password as an argument is a usage error", async () => {
            const result = await cli(["entry", "add", "Email/Arg", "--password", "secret"]);
            assert.equal(result.code, 2);
            assert.match(result.stderr, /Unknown option.*--password/i);
        });

        test("a title that exists in the group: exit 1 (exists), nothing added", async () => {
            const result = await cli(["entry", "add", "Email/GitHub", "--password-stdin", "--json"], { input: "x\n" });
            assert.equal(result.code, 1);
            assert.equal(json(result).error.code, "exists");
            const group = groupAt(await saved(), ["Email"]);
            assert.equal(group.getEntries().filter((entry) => entry.getProperty("title") === "GitHub").length, 1);
        });

        test("a missing group: exit 3; no group: exit 2; inside Trash: exit 2", async () => {
            assert.equal((await cli(["entry", "add", "Nope/X", "--generate"])).code, 3);
            assert.equal((await cli(["entry", "add", "work/X", "--generate"])).code, 2);
            const trash = await cli(["entry", "add", "Trash/X", "--generate"]);
            assert.equal(trash.code, 2);
            assert.match(trash.stderr, /Trash/);
        });
    });

    describe("entry edit, set and unset", () => {
        test("edit --username --url changes those and leaves the password", async () => {
            ok(await cli(["entry", "edit", "General/EditMe", "--username", "edited", "--url", "https://edited.example"]));
            const entry = await savedEntry(["General"], "EditMe");
            assert.equal(entry.getProperty("username"), "edited");
            assert.equal(entry.getProperty("URL"), "https://edited.example");
            assert.equal(entry.getProperty("password"), "EditMe-pass");
        });

        test("edit --title renames; a title that exists in the group: exit 1", async () => {
            ok(await cli(["entry", "edit", "General/MoveMe", "--title", "Moved Title"]));
            assert.ok(await savedEntry(["General"], "Moved Title"));
            ok(await cli(["entry", "edit", "General/Moved Title", "--title", "MoveMe"]));
            const clash = await cli(["entry", "edit", "General/MoveMe", "--title", "Clash", "--json"]);
            assert.equal(clash.code, 1);
            assert.equal(json(clash).error.code, "exists");
            assert.ok(await savedEntry(["General"], "MoveMe"));
        });

        test("edit with nothing to change, or with a title containing '/': exit 2", async () => {
            const nothing = await cli(["entry", "edit", "General/EditMe"]);
            assert.equal(nothing.code, 2);
            assert.match(nothing.stderr, /nothing to change/i);
            const slash = await cli(["entry", "edit", "General/EditMe", "--title", "a/b"]);
            assert.equal(slash.code, 2);
            assert.match(slash.stderr, /contain '\/'/);
        });

        test("set password --stdin: the first value of stdin, not printed", async () => {
            const result = ok(await cli(["entry", "set", "General/EditMe", "password", "--stdin"], { input: "new-pass-1\n" }));
            noLeak(result, ["new-pass-1"]);
            assert.equal((await savedEntry(["General"], "EditMe")).getProperty("password"), "new-pass-1");
        });

        test("set notes --stdin keeps several lines, less one final newline", async () => {
            ok(await cli(["entry", "set", "General/EditMe", "notes", "--stdin"], { input: "line one\nline two\n" }));
            assert.equal((await savedEntry(["General"], "EditMe")).getProperty("notes"), "line one\nline two");
        });

        test("set password --generate replaces it with a new one", async () => {
            const result = ok(await cli(["entry", "set", "General/EditMe", "password", "--generate"]));
            const password = (await savedEntry(["General"], "EditMe")).getProperty("password");
            assert.equal(password.length, 32);
            assert.notEqual(password, "new-pass-1");
            noLeak(result, [password]);
        });

        test("set a custom field, then unset it", async () => {
            ok(await cli(["entry", "set", "General/EditMe", "Recovery code", "--stdin"], { input: "RC-998\n" }));
            assert.equal((await savedEntry(["General"], "EditMe")).getProperty("Recovery code"), "RC-998");
            ok(await cli(["entry", "unset", "General/EditMe", "Recovery code"]));
            assert.equal((await savedEntry(["General"], "EditMe")).getProperty("Recovery code"), undefined);
            assert.equal((await cli(["entry", "unset", "General/EditMe", "Recovery code"])).code, 3);
        });

        test("set and unset refuse the title (exit 2); set needs --stdin, --generate or a terminal", async () => {
            assert.equal((await cli(["entry", "set", "General/EditMe", "title", "--stdin"], { input: "T\n" })).code, 2);
            assert.equal((await cli(["entry", "unset", "General/EditMe", "title"])).code, 2);
            const none = await cli(["entry", "set", "General/EditMe", "password"], { timeoutMs: 10000 });
            assert.equal(none.code, 2);
            assert.match(none.stderr, /--stdin|--generate/);
        });

        test("--id names the entry for set", async () => {
            ok(await cli(["entry", "set", "--id", fixture.ids.EditMe, "username", "--stdin"], { input: "by-id\n" }));
            assert.equal((await savedEntry(["General"], "EditMe")).getProperty("username"), "by-id");
        });

        test("the daemon never sends a value back", async () => {
            const reply = await send(home, "entry-set", { id: workID, path: ["General", "EditMe"], field: "password", value: "daemon-echo-check" });
            assert.equal(reply.status, "ok", reply.error);
            assert.ok(!JSON.stringify(reply).includes("daemon-echo-check"));
            const create = await send(home, "entry-create", { id: workID, path: ["Email", "Echo"], properties: { password: "create-echo-check" } });
            assert.equal(create.status, "ok", create.error);
            assert.ok(!JSON.stringify(create).includes("create-echo-check"));
        });
    });

    describe("entry move and delete", () => {
        test("move to another group in the vault", async () => {
            const out = json(ok(await cli(["entry", "move", "General/MoveMe", "Email", "--json"])));
            assert.equal(out.path, "work/Email/MoveMe");
            const entry = await savedEntry(["Email"], "MoveMe");
            assert.equal(entry?.id, fixture.ids.MoveMe);
            assert.equal(await savedEntry(["General"], "MoveMe"), null);
        });

        test("move onto a title that exists there: exit 1; into Trash: exit 2; a missing group: exit 3", async () => {
            assert.equal((await cli(["entry", "move", "General/Clash", "Email"])).code, 1);
            const trash = await cli(["entry", "move", "General/Clash", "Trash"]);
            assert.equal(trash.code, 2);
            assert.match(trash.stderr, /entry delete/);
            assert.equal((await cli(["entry", "move", "General/Clash", "Nope"])).code, 3);
            assert.ok(await savedEntry(["General"], "Clash"), "Clash moved");
        });

        test("delete moves to Trash", async () => {
            const out = json(ok(await cli(["entry", "delete", "General/DeleteMe", "--json"])));
            assert.equal(out.deleted, "trash");
            const entry = (await saved()).findEntryByID(fixture.ids.DeleteMe);
            assert.ok(entry, "DeleteMe is gone, not in Trash");
            assert.equal(entry.isInTrash(), true);
        });

        test("an entry already in Trash needs --permanent; --permanent needs --yes without a terminal", async () => {
            const again = await cli(["entry", "delete", "Trash/DeleteMe"]);
            assert.equal(again.code, 2);
            assert.match(again.stderr, /--permanent/);
            const noYes = await cli(["entry", "delete", "Trash/DeleteMe", "--permanent"], { timeoutMs: 10000 });
            assert.equal(noYes.code, 2);
            assert.match(noYes.stderr, /--yes/);
            assert.ok((await saved()).findEntryByID(fixture.ids.DeleteMe), "deleted without --yes");
            const out = json(ok(await cli(["entry", "delete", "Trash/DeleteMe", "--permanent", "--yes", "--json"])));
            assert.equal(out.deleted, "permanent");
            assert.equal((await saved()).findEntryByID(fixture.ids.DeleteMe), null);
        });

        test("--permanent --yes outside Trash deletes for good", async () => {
            ok(await cli(["entry", "delete", "General/GoneNow", "--permanent", "--yes"]));
            assert.equal((await saved()).findEntryByID(fixture.ids.GoneNow), null);
        });
    });

    describe("groups", () => {
        test("group add: a subgroup and a root group; an existing title: exit 1", async () => {
            const out = json(ok(await cli(["group", "add", "Email/Work", "--json"])));
            assert.equal(out.path, "work/Email/Work");
            assert.ok(groupAt(await saved(), ["Email", "Work"]));
            ok(await cli(["group", "add", "work/Top"]));
            assert.ok(groupAt(await saved(), ["Top"]));
            const exists = await cli(["group", "add", "Email", "--json"]);
            assert.equal(exists.code, 1);
            assert.equal(json(exists).error.code, "exists");
        });

        test("group add: a missing parent: exit 3; inside Trash: exit 2", async () => {
            assert.equal((await cli(["group", "add", "Nope/X"])).code, 3);
            assert.equal((await cli(["group", "add", "Trash/X"])).code, 2);
        });

        test("group rename; onto a sibling's title: exit 1; Trash: exit 2", async () => {
            ok(await cli(["group", "rename", "Email/Work", "Office"]));
            assert.ok(groupAt(await saved(), ["Email", "Office"]));
            assert.equal(groupAt(await saved(), ["Email", "Work"]), null);
            assert.equal((await cli(["group", "rename", "Top", "General"])).code, 1);
            assert.equal((await cli(["group", "rename", "Trash", "Bin"])).code, 2);
            assert.equal((await cli(["group", "rename", "Top", "a/b"])).code, 2);
        });

        test("group move into a group and to the vault root", async () => {
            const out = json(ok(await cli(["group", "move", "Email/Office", "General", "--json"])));
            assert.equal(out.path, "work/General/Office");
            assert.ok(groupAt(await saved(), ["General", "Office"]));
            ok(await cli(["group", "move", "General/Office", "work"]));
            assert.ok(groupAt(await saved(), ["Office"]));
        });

        test("group move into itself or below itself: exit 1; Trash cannot move; into Trash: exit 2", async () => {
            ok(await cli(["group", "add", "Office/Inner"]));
            assert.equal((await cli(["group", "move", "Office", "Office/Inner"])).code, 1);
            assert.equal((await cli(["group", "move", "Office", "Office"])).code, 1);
            assert.equal((await cli(["group", "move", "Trash", "General"])).code, 2);
            const into = await cli(["group", "move", "Office", "Trash"]);
            assert.equal(into.code, 2);
            assert.match(into.stderr, /group delete/);
            assert.ok(groupAt(await saved(), ["Office", "Inner"]));
        });

        test("group delete moves to Trash, with its entries; then --permanent --yes", async () => {
            ok(await cli(["entry", "add", "Office/Inner/Kept", "--password-stdin"], { input: "inner-pass\n" }));
            const keptID = (await savedEntry(["Office", "Inner"], "Kept")).id;
            const out = json(ok(await cli(["group", "delete", "Office", "--json"])));
            assert.equal(out.deleted, "trash");
            const vault = await saved();
            assert.equal(groupAt(vault, ["Office"]), null);
            assert.ok(groupAt(vault, ["Trash", "Office", "Inner"]));
            assert.equal(vault.findEntryByID(keptID).isInTrash(), true);
            assert.equal((await cli(["group", "delete", "Trash/Office"])).code, 2);
            ok(await cli(["group", "delete", "Trash/Office", "--permanent", "--yes"]));
            const after = await saved();
            assert.equal(groupAt(after, ["Trash", "Office"]), null);
            assert.equal(after.findEntryByID(keptID), null);
        });

        test("Trash itself cannot be deleted (exit 2)", async () => {
            const result = await cli(["group", "delete", "Trash", "--permanent", "--yes"]);
            assert.equal(result.code, 2);
            assert.match(result.stderr, /Trash cannot/);
            assert.ok(groupAt(await saved(), ["Trash"]));
        });

        test("two groups with the same title: exit 5; --id picks one", async () => {
            const result = await cli(["group", "rename", "Dup", "Dup One"]);
            assert.equal(result.code, 5);
            ok(await cli(["group", "rename", "--id", fixture.dupIDs[0], "Dup One"]));
            const vault = await saved();
            assert.equal(vault.findGroupByID(fixture.dupIDs[0]).getTitle(), "Dup One");
            assert.equal(vault.findGroupByID(fixture.dupIDs[1]).getTitle(), "Dup");
        });
    });

    describe("across vaults and on a locked vault", () => {
        test("moves between vaults are refused (exit 2)", async () => {
            await makeFixtureVault(HOMEVAULT, PASSWORD);
            ok(await cli(["vault", "add", HOMEVAULT, "--name", "home", "--password-stdin"], { input: PASSWORD_IN }));
            const entry = await cli(["entry", "move", "work/General/Clash", "home/Email"]);
            assert.equal(entry.code, 2);
            assert.match(entry.stderr, /same vault/);
            const group = await cli(["group", "move", "work/Top", "home"]);
            assert.equal(group.code, 2);
            assert.ok(await savedEntry(["General"], "Clash"));
            assert.ok(groupAt(await saved(), ["Top"]));
        });

        test("a locked vault: exit 4, nothing changed", async () => {
            ok(await cli(["lock", "work"]));
            for (const args of [
                ["entry", "add", "work/Email/Locked", "--generate"],
                ["entry", "edit", "work/General/EditMe", "--username", "x"],
                ["group", "add", "work/Locked"]
            ]) {
                assert.equal((await cli(args)).code, 4, `bcup ${args.join(" ")}`);
            }
            assert.equal(await savedEntry(["Email"], "Locked"), null);
            assert.equal(groupAt(await saved(), ["Locked"]), null);
        });
    });
});
