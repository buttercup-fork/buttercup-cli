// The daemon's message protocol end to end: a real daemon process, a real vault
// file, the cli's own client code. Pins today's behaviour before the core upgrade.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { rawRequest, startDaemon, useTempHome, waitForPortFree } from "./helpers.mjs";

const home = useTempHome();
const { generateKeyPair, storeKeys, getKeys } = await import("../dist/library/keys.js");
const { sendMessage, daemonRunning } = await import("../dist/client/request.js");

const PASSWORD = "correct horse battery staple";
const VAULT_PATH = path.join(home.home, "work.bcup");

async function send(type, payload) {
    return sendMessage(payload === undefined ? { type } : { type, payload }, await getKeys());
}

describe("daemon protocol", () => {
    let daemon;
    let keyPair;
    let sourceID;

    before(async () => {
        keyPair = await generateKeyPair();
        await storeKeys(keyPair);
        daemon = await startDaemon(home.env, keyPair);
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("answers GET / with its type", async () => {
        assert.equal(await daemonRunning(), true);
        const reply = await rawRequest("GET");
        assert.equal(reply.status, 200);
        assert.equal(JSON.parse(reply.body).type, "bcup-cli-daemon");
    });

    test("refuses a request it cannot decrypt", async () => {
        const reply = await rawRequest("POST", "not encrypted", { "Content-Type": "text/plain" });
        assert.equal(reply.status, 401);
    });

    test("creates a new file vault and keeps it unlocked", async () => {
        const reply = await send("add-vault", {
            initialise: true,
            masterPassword: PASSWORD,
            name: "work",
            path: VAULT_PATH,
            type: "file"
        });
        assert.equal(reply.status, "ok", reply.error);
        sourceID = reply.payload.sourceID;
        assert.match(sourceID, /^[0-9a-f-]{36}$/);
        assert.equal(existsSync(VAULT_PATH), true);
    });

    test("lists the vault", async () => {
        const reply = await send("list-sources", { locked: true, unlocked: true });
        assert.equal(reply.status, "ok", reply.error);
        assert.equal(reply.payload.sources.length, 1);
        const [source] = reply.payload.sources;
        assert.equal(source.id, sourceID);
        assert.equal(source.name, "work");
        assert.equal(source.type, "file");
        assert.equal(source.status, "unlocked");
        assert.equal(source.index, 0);
    });

    test("returns the vault's groups by index and by name", async () => {
        for (const payload of [{ index: 0 }, { vault: "work" }, { id: sourceID }]) {
            const reply = await send("vault-contents", payload);
            assert.equal(reply.status, "ok", reply.error);
            const titles = reply.payload.vault.groups.map((group) => group.title).sort();
            assert.deepEqual(titles, ["General", "Trash"]);
        }
    });

    test("locks all vaults", async () => {
        const reply = await send("lock-sources", { all: true });
        assert.equal(reply.status, "ok", reply.error);
        assert.deepEqual(reply.payload.lockedIDs, [sourceID]);
        const list = await send("list-sources", { locked: true, unlocked: true });
        assert.equal(list.payload.sources[0].status, "locked");
    });

    test("refuses contents of a locked vault", async () => {
        const reply = await send("vault-contents", { index: 0 });
        assert.equal(reply.status, "error");
        assert.match(reply.error, /not unlocked/);
    });

    test("refuses a wrong password, then unlocks with the right one", async () => {
        const wrong = await send("unlock-source", { id: sourceID, masterPassword: "wrong" });
        assert.equal(wrong.status, "error");
        const right = await send("unlock-source", { index: 0, masterPassword: PASSWORD });
        assert.equal(right.status, "ok", right.error);
        assert.equal(right.payload.vault.status, "unlocked");
    });

    test("keeps the vault across a daemon restart (locked, then unlockable)", async () => {
        await send("shutdown");
        await daemon.stop();
        daemon = await startDaemon(home.env, keyPair);
        const list = await send("list-sources", { locked: true, unlocked: true });
        assert.equal(list.status, "ok", list.error);
        assert.equal(list.payload.sources.length, 1);
        assert.equal(list.payload.sources[0].id, sourceID);
        assert.equal(list.payload.sources[0].status, "locked");
        const unlocked = await send("unlock-source", { id: sourceID, masterPassword: PASSWORD });
        assert.equal(unlocked.status, "ok", unlocked.error);
    });

    test("removes the vault from the list but keeps the file", async () => {
        const reply = await send("remove-sources", { all: false, id: sourceID });
        assert.equal(reply.status, "ok", reply.error);
        assert.deepEqual(reply.payload.removedIDs, [sourceID]);
        const list = await send("list-sources", { locked: true, unlocked: true });
        assert.equal(list.payload.sources.length, 0);
        assert.equal(existsSync(VAULT_PATH), true);
    });

    test("adds an existing vault file without creating it again", async () => {
        const reply = await send("add-vault", {
            initialise: false,
            masterPassword: PASSWORD,
            name: "again",
            path: VAULT_PATH,
            type: "file"
        });
        assert.equal(reply.status, "ok", reply.error);
        const contents = await send("vault-contents", { vault: "again" });
        assert.equal(contents.status, "ok", contents.error);
    });

    test("does not create a vault in a folder that does not exist", async () => {
        const reply = await send("add-vault", {
            initialise: true,
            masterPassword: PASSWORD,
            name: "nofolder",
            path: path.join(home.home, "missing", "vault.bcup"),
            type: "file"
        });
        assert.equal(reply.status, "error");
        assert.match(reply.error, /ENOENT/);
        // Today's behaviour, a bug (B-703): the failed vault stays in the list, locked
        const list = await send("list-sources", { locked: true, unlocked: true });
        const failed = list.payload.sources.find((source) => source.name === "nofolder");
        assert.equal(failed?.status, "locked");
    });

    test("answers an unknown command with an error", async () => {
        const reply = await send("no-such-command");
        assert.equal(reply.status, "error");
        assert.match(reply.error, /Invalid command/);
    });

    test("shuts down on request", async () => {
        const reply = await send("shutdown");
        assert.equal(reply.status, "ok");
        await waitForPortFree();
        assert.equal(await daemonRunning(), false);
    });
});
