// The command line against a daemon the test started (so the cli never launches
// one itself with the real home). Only commands that need no prompt.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { ROOT, runCli, startDaemon, useTempHome, waitForPortFree } from "./helpers.mjs";

const home = useTempHome();
const { generateKeyPair, storeKeys, getKeys } = await import("../dist/library/keys.js");
const { sendMessage } = await import("../dist/client/request.js");
const { version } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

const PASSWORD = "cli test password";

describe("command line", () => {
    let daemon;

    before(async () => {
        const keyPair = await generateKeyPair();
        await storeKeys(keyPair);
        daemon = await startDaemon(home.env, keyPair);
        const reply = await sendMessage(
            {
                type: "add-vault",
                payload: {
                    initialise: true,
                    masterPassword: PASSWORD,
                    name: "personal",
                    path: path.join(home.home, "personal.bcup"),
                    type: "file"
                }
            },
            await getKeys()
        );
        assert.equal(reply.status, "ok", reply.error);
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("--version prints the package version", async () => {
        const { code, stdout } = await runCli(["--version"], home.env);
        assert.equal(code, 0);
        assert.equal(stdout.trim(), version);
    });

    test("--help lists the commands", async () => {
        const { code, stdout } = await runCli(["--help"], home.env);
        assert.equal(code, 0);
        assert.match(stdout, /Usage: bcup <command> \[options\]/);
        for (const command of ["add", "list", "lock", "remove", "shutdown", "unlock"]) {
            assert.match(stdout, new RegExp(`\\t${command}\\t`));
        }
    });

    test("no arguments shows the daemon as online", async () => {
        const { code, stdout } = await runCli([], home.env);
        assert.equal(code, 0);
        assert.match(stdout, /Daemon\s+\[ONLINE/);
    });

    test("list vaults --output json", async () => {
        const { code, stdout } = await runCli(["list", "vaults", "--output", "json"], home.env);
        assert.equal(code, 0, stdout);
        const sources = JSON.parse(stdout);
        assert.equal(sources.length, 1);
        assert.equal(sources[0].name, "personal");
        assert.equal(sources[0].status, "unlocked");
    });

    test("list vaults as a table", async () => {
        const { code, stdout } = await runCli(["list", "vaults"], home.env);
        assert.equal(code, 0, stdout);
        assert.match(stdout, /personal/);
        assert.match(stdout, /unlocked/);
    });

    test("list groups and entries by index", async () => {
        const groups = await runCli(["list", "groups", "--index", "0"], home.env);
        assert.equal(groups.code, 0, groups.stdout);
        assert.match(groups.stdout, /General/);
        assert.match(groups.stdout, /Trash/);
        const entries = await runCli(["list", "entries", "--vault", "personal"], home.env);
        assert.equal(entries.code, 0, entries.stdout);
        assert.match(entries.stdout, /General/);
    });

    test("an unknown command fails with a message", async () => {
        const { code, stdout } = await runCli(["frobnicate"], home.env);
        assert.equal(code, 1);
        assert.match(stdout, /Unknown command: frobnicate/);
    });

    test("lock --all locks the vault", async () => {
        const { code } = await runCli(["lock", "--all"], home.env);
        assert.equal(code, 0);
        const list = await runCli(["list", "vaults", "--output", "json"], home.env);
        assert.equal(JSON.parse(list.stdout)[0].status, "locked");
    });

    test("shutdown stops the daemon", async () => {
        const { code, stdout } = await runCli(["shutdown"], home.env);
        assert.equal(code, 0);
        assert.match(stdout, /Sent shutdown command/);
        await waitForPortFree();
        const status = await runCli([], home.env);
        assert.match(status.stdout, /Daemon\s+\[OFFLINE/);
    });
});
