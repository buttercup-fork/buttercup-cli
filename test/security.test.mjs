// Daemon transport and authentication (step 2, C-055; B-318 to B-320, B-322, B-323,
// B-704). The protocol is described at the top of helpers.mjs.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import {
    MAX_BODY,
    OLD_FIXED_PORT,
    authHeaders,
    daemonPort,
    daemonToken,
    expectedProof,
    nonLoopbackIPv4,
    rawRequest,
    readDaemonFile,
    send,
    startDaemon,
    useTempHome
} from "./helpers.mjs";

const home = useTempHome();
const POSIX = process.platform !== "win32";
const PASSWORD = "security test password";

/** The real token with its last character changed: same length, wrong value */
function nearToken() {
    const token = daemonToken(home);
    return token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
}

describe("daemon security", () => {
    let daemon;

    before(async () => {
        daemon = await startDaemon(home);
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("writes daemon.json with its pid, an OS-chosen port and a 256-bit token (B-704)", () => {
        const info = readDaemonFile(home);
        assert.ok(info, `no ${home.daemonFile}`);
        assert.equal(info.pid, daemon.proc.pid);
        assert.ok(Number.isInteger(info.port) && info.port > 0, `port ${info.port}`);
        assert.notEqual(info.port, OLD_FIXED_PORT, "still the fixed port");
        assert.match(info.token, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(Buffer.from(info.token, "base64url").length, 32);
    });

    test("daemon.json is 0600 and its folder 0700 (B-319, B-320)", { skip: !POSIX && "POSIX modes" }, () => {
        assert.ok(existsSync(home.daemonFile), `no ${home.daemonFile}`);
        assert.equal((statSync(home.daemonFile).mode & 0o777).toString(8), "600");
        assert.equal((statSync(home.configDir).mode & 0o777).toString(8), "700");
    });

    test("is reachable on 127.0.0.1 only, not on ::1 or the network (B-318)", async () => {
        const port = daemonPort(home);
        const v6 = await rawRequest({ host: "::1", port, headers: authHeaders(home) });
        assert.equal(v6.status, 0, "answered on ::1");
        const address = nonLoopbackIPv4();
        assert.ok(address, "this machine has no non-loopback IPv4 address to try");
        const lan = await rawRequest({ host: address, port, headers: authHeaders(home) });
        assert.equal(lan.status, 0, `answered on ${address}`);
    });

    test("GET / without the token: 401 and nothing about the daemon (B-323)", async () => {
        const reply = await rawRequest({ port: daemonPort(home) });
        assert.equal(reply.status, 401);
        assert.doesNotMatch(reply.body, /bcup|ttl/i);
    });

    test("refuses a wrong token, of the same length or not, on GET and POST (B-320)", async () => {
        const port = daemonPort(home);
        for (const token of [nearToken(), "short", daemonToken(home) + "x"]) {
            const get = await rawRequest({ port, headers: { Authorization: `Bearer ${token}` } });
            assert.equal(get.status, 401, `GET with ${token}`);
            const post = await rawRequest({
                port,
                method: "POST",
                headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
                body: JSON.stringify({ type: "list-sources", payload: { locked: true, unlocked: true } })
            });
            assert.equal(post.status, 401, `POST with ${token}`);
        }
    });

    test("proves it holds the token when asked, and only to a caller with the token", async () => {
        const port = daemonPort(home);
        const challenge = randomBytes(32).toString("hex");
        const reply = await rawRequest({ port, headers: authHeaders(home, { "X-Bcup-Challenge": challenge }) });
        assert.equal(reply.status, 200);
        assert.equal(reply.headers["x-bcup-proof"], expectedProof(daemonToken(home), challenge));
        const anonymous = await rawRequest({ port, headers: { "X-Bcup-Challenge": challenge } });
        assert.equal(anonymous.status, 401);
        assert.equal(anonymous.headers["x-bcup-proof"], undefined);
    });

    test("refuses a foreign Host header (DNS rebinding) and any Origin (browsers)", async () => {
        const port = daemonPort(home);
        const host = await rawRequest({ port, headers: authHeaders(home, { Host: `bcup.example:${port}` }) });
        assert.equal(host.status, 403, "foreign Host");
        const origin = await rawRequest({ port, headers: authHeaders(home, { Origin: "http://bcup.example" }) });
        assert.equal(origin.status, 403, "Origin header");
    });

    test("checks the token before the body, and refuses bodies over 1 MiB (B-323)", async () => {
        const port = daemonPort(home);
        const big = JSON.stringify({ type: "list-sources", payload: { pad: "x".repeat(MAX_BODY + 1024) } });
        const anonymous = await rawRequest({ port, method: "POST", headers: { "Content-Type": "application/json" }, body: big });
        assert.equal(anonymous.status, 401, `anonymous: ${anonymous.status || anonymous.error}`);
        const authed = await rawRequest({ port, method: "POST", headers: authHeaders(home, { "Content-Type": "application/json" }), body: big });
        assert.equal(authed.status, 413, `with token: ${authed.status || authed.error}`);
    });

    test("writes the vault list 0600 (B-322)", { skip: !POSIX && "POSIX modes" }, async () => {
        const reply = await send(home, "add-vault", {
            initialise: true,
            masterPassword: PASSWORD,
            name: "modes",
            path: path.join(home.home, "modes.bcup"),
            type: "file"
        });
        assert.equal(reply.status, "ok", reply.error);
        const sources = path.join(home.configDir, "sources.json");
        assert.ok(existsSync(sources), "no sources.json");
        assert.equal((statSync(sources).mode & 0o777).toString(8), "600", "sources.json");
        const cache = path.join(home.configDir, "cache.json");
        if (existsSync(cache)) assert.equal((statSync(cache).mode & 0o777).toString(8), "600", "cache.json");
    });

    test("a new launch gets a new token and port; the old token stops working", async () => {
        const first = readDaemonFile(home);
        assert.ok(first, `no ${home.daemonFile}`);
        await send(home, "shutdown");
        await daemon.waitExit(5000);
        daemon = await startDaemon(home);
        const second = readDaemonFile(home);
        assert.notEqual(second.token, first.token);
        const reply = await rawRequest({ port: second.port, headers: { Authorization: `Bearer ${first.token}` } });
        assert.equal(reply.status, 401);
    });

    test("deletes daemon.json when its TTL runs out", async () => {
        await send(home, "shutdown");
        await daemon.waitExit(5000);
        daemon = await startDaemon(home, 1500);
        assert.ok(existsSync(home.daemonFile), `no ${home.daemonFile}`);
        await daemon.waitExit(6000);
        assert.equal(existsSync(home.daemonFile), false, "daemon.json left behind");
    });
});
