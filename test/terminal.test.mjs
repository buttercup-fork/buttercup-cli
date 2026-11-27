// Vault text on the terminal (B-843). Titles, usernames, URLs and group names can come
// from a vault others edit, so text output shows their control characters as \xNN
// instead of sending them to the terminal (which would act on them: set the clipboard,
// move the cursor, rewrite the screen). --json carries the values as they are, escaped
// by JSON itself.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { makeFixtureVault, runCli, send, startDaemon, useTempHome } from "./helpers.mjs";

const home = useTempHome();
const PASSWORD = "terminal test password";
const WORK = path.join(home.home, "work.bcup");

// An OSC 52 "set the clipboard" sequence, a clear-screen CSI and an 8-bit CSI (C1)
const TITLE = "Mail\u001b]52;c;ZWNobyBwd25lZA==\u0007Box";
const USERNAME = "user\u001b[2J";
const URL = "https://example.com/\u009b31m";
const GROUP = "Hos\u001btile";

/** Every control character except the line breaks the cli itself prints */
const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

const cli = (args, options = {}) => runCli(args, home.env, { cwd: home.home, ...options });

function assertNoControl(result, label) {
    for (const [stream, text] of [["stdout", result.stdout], ["stderr", result.stderr]]) {
        const match = RAW_CONTROL.exec(text);
        assert.equal(match, null, `${label}: ${stream} has a raw control character at ${match?.index}: ${JSON.stringify(text)}`);
    }
}

describe("vault text on the terminal (B-843)", () => {
    let daemon;

    before(async () => {
        await makeFixtureVault(WORK, PASSWORD, (vault) => {
            vault.createGroup(GROUP).createEntry(TITLE).setProperty("username", USERNAME).setProperty("url", URL).setProperty("password", "pw");
            return {};
        });
        daemon = await startDaemon(home);
        const reply = await send(home, "add-vault", { initialise: false, masterPassword: PASSWORD, name: "work", path: WORK, type: "file" });
        assert.equal(reply.status, "ok", reply.error);
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("list shows control characters in titles, usernames, URLs and group names as \\xNN", async () => {
        const result = await cli(["list", "work"]);
        assert.equal(result.code, 0, result.stderr);
        assertNoControl(result, "list");
        assert.ok(result.stdout.includes("Mail\\x1b]52;c;ZWNobyBwd25lZA==\\x07Box"), result.stdout);
        assert.ok(result.stdout.includes("user\\x1b[2J"), result.stdout);
        assert.ok(result.stdout.includes("https://example.com/\\x9b31m"), result.stdout);
        assert.ok(result.stdout.includes("Hos\\x1btile/"), result.stdout);
    });

    test("search shows them the same way", async () => {
        const result = await cli(["search", "mail"]);
        assert.equal(result.code, 0, result.stderr);
        assertNoControl(result, "search");
        assert.ok(result.stdout.includes("work/Hos\\x1btile/Mail\\x1b]52"), result.stdout);
    });

    test("an error message that quotes a title shows them the same way", async () => {
        const result = await cli(["get", "--field", "nosuch", `work/${GROUP}/${TITLE}`]);
        assert.equal(result.code, 3, result.stderr);
        assertNoControl(result, "get error");
        assert.ok(result.stderr.includes("Mail\\x1b]52"), result.stderr);
    });

    test("a change reports the entry's path the same way", async () => {
        const result = await cli(["entry", "edit", `work/${GROUP}/${TITLE}`, "--url", "https://example.com/"]);
        assert.equal(result.code, 0, result.stderr);
        assertNoControl(result, "entry edit");
        assert.ok(result.stdout.includes("Hos\\x1btile/Mail\\x1b]52"), result.stdout);
    });

    test("--json carries the values as they are", async () => {
        const result = await cli(["list", "work", "--json"]);
        assert.equal(result.code, 0, result.stderr);
        assertNoControl(result, "list --json");
        const tree = JSON.parse(result.stdout);
        const group = tree.groups.find((item) => item.title === GROUP);
        assert.ok(group, result.stdout);
        assert.equal(group.entries[0].title, TITLE);
        assert.equal(group.entries[0].username, USERNAME);
    });
});
