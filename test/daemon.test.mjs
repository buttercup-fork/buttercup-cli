// The daemon's commands end to end: a real daemon process, a real vault file.
// Transport and authentication are in security.test.mjs.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
    authHeaders,
    daemonPort,
    rawRequest,
    readDaemonFile,
    send as sendTo,
    startDaemon,
    useTempHome
} from "./helpers.mjs";

const home = useTempHome();

const PASSWORD = "correct horse battery staple";
const VAULT_PATH = path.join(home.home, "work.bcup");

const send = (type, payload) => sendTo(home, type, payload);

describe("daemon protocol", () => {
    let daemon;
    let sourceID;

    before(async () => {
        daemon = await startDaemon(home);
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("answers GET / with its type", async () => {
        const reply = await rawRequest({ port: daemonPort(home), headers: authHeaders(home) });
        assert.equal(reply.status, 200);
        assert.equal(JSON.parse(reply.body).type, "bcup-cli-daemon");
    });

    test("refuses a command without the token", async () => {
        const reply = await rawRequest({
            port: daemonPort(home),
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "list-sources", payload: { locked: true, unlocked: true } })
        });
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

    test("returns the vault's tree by id (3a: list-tree)", async () => {
        const reply = await send("list-tree", { id: sourceID });
        assert.equal(reply.status, "ok", reply.error);
        assert.equal(reply.payload.vault.id, sourceID);
        assert.equal(reply.payload.group, null);
        assert.deepEqual(reply.payload.groups.map((group) => group.title).sort(), ["General", "Trash"]);
    });

    test("no longer has vault-contents, which sent the whole vault with every secret (3a)", async () => {
        const reply = await send("vault-contents", { id: sourceID });
        assert.equal(reply.status, "error");
        assert.match(reply.error, /Invalid command/);
    });

    test("locks all vaults", async () => {
        const reply = await send("lock-sources", { all: true });
        assert.equal(reply.status, "ok", reply.error);
        assert.deepEqual(reply.payload.lockedIDs, [sourceID]);
        const list = await send("list-sources", { locked: true, unlocked: true });
        assert.equal(list.payload.sources[0].status, "locked");
    });

    test("refuses the tree of a locked vault, with code locked", async () => {
        const reply = await send("list-tree", { id: sourceID });
        assert.equal(reply.status, "error");
        assert.equal(reply.code, "locked");
        assert.match(reply.error, /locked/);
    });

    test("refuses a wrong password, then unlocks with the right one", async () => {
        const wrong = await send("unlock-source", { id: sourceID, masterPassword: "wrong" });
        assert.equal(wrong.status, "error");
        const right = await send("unlock-source", { id: sourceID, masterPassword: PASSWORD });
        assert.equal(right.status, "ok", right.error);
        assert.equal(right.payload.vault.status, "unlocked");
    });

    test("locks one vault by id (B-700)", async () => {
        const status = async () => (await send("list-sources", { locked: true, unlocked: true })).payload.sources[0].status;
        const byID = await send("lock-sources", { id: sourceID });
        assert.equal(byID.status, "ok", byID.error);
        assert.deepEqual(byID.payload.lockedIDs, [sourceID]);
        assert.equal(await status(), "locked", "lock by id left the vault unlocked");
    });

    test("keeps the vault across a daemon restart (locked, then unlockable)", async () => {
        await send("shutdown");
        await daemon.stop();
        daemon = await startDaemon(home);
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
        const contents = await send("list-tree", { id: reply.payload.sourceID });
        assert.equal(contents.status, "ok", contents.error);
    });

    test("add-vault: creating over an existing file is refused (code exists), the file untouched (3a)", async () => {
        const before = readFileSync(VAULT_PATH);
        const reply = await send("add-vault", {
            initialise: true,
            masterPassword: "another password",
            name: "clobber",
            path: VAULT_PATH,
            type: "file"
        });
        assert.equal(reply.status, "error");
        assert.equal(reply.code, "exists");
        assert.deepEqual(readFileSync(VAULT_PATH), before, "vault file changed");
    });

    test("add-vault: a missing file without initialise is code not_found; a taken name is code exists (3a)", async () => {
        const missing = await send("add-vault", {
            initialise: false,
            masterPassword: PASSWORD,
            name: "missing",
            path: path.join(home.home, "missing.bcup"),
            type: "file"
        });
        assert.equal(missing.code, "not_found", missing.error);
        const taken = await send("add-vault", {
            initialise: false,
            masterPassword: PASSWORD,
            name: "again",
            path: VAULT_PATH,
            type: "file"
        });
        assert.equal(taken.code, "exists", taken.error);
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
        // B-703: a vault that failed to add must not stay in the list
        const list = await send("list-sources", { locked: true, unlocked: true });
        const names = list.payload.sources.map((source) => source.name);
        assert.deepEqual(names, ["again"]);
    });

    test("answers an unknown command with an error", async () => {
        const reply = await send("no-such-command");
        assert.equal(reply.status, "error");
        assert.match(reply.error, /Invalid command/);
    });

    test("names a vault it cannot find instead of failing inside (B-702)", async () => {
        const id = randomUUID();
        const cases = [
            ["unlock-source", { id, masterPassword: PASSWORD }],
            ["list-tree", { id }],
            ["lock-sources", { id }],
            ["remove-sources", { id }]
        ];
        for (const [type, payload] of cases) {
            const reply = await send(type, payload);
            const label = `${type} ${JSON.stringify(payload)}`;
            assert.equal(reply.status, "error", `${label} answered ${reply.status}`);
            assert.equal(reply.code, "not_found", `${label}: code ${reply.code}`);
            assert.match(reply.error, /^No vault with id /, `${label}: ${reply.error}`);
        }
        const list = await send("list-sources", { locked: true, unlocked: true });
        assert.deepEqual(list.payload.sources.map((source) => source.name), ["again"]);
    });

    test("shuts down on request: the process exits and daemon.json goes", async () => {
        const port = daemonPort(home);
        const reply = await send("shutdown");
        assert.equal(reply.status, "ok");
        await daemon.waitExit(5000);
        assert.equal(readDaemonFile(home), null, "daemon.json left behind");
        assert.equal((await rawRequest({ port })).status, 0, "something still answers on the daemon's port");
    });
});
