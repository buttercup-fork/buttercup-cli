// Test helpers: an isolated home folder, a daemon started with it, and raw HTTP.
// Tests start the daemon themselves (except test/launch.test.mjs) and point every
// process at a temporary home, so nothing touches the real ~/.buttercup/cli.
//
// The daemon protocol these tests expect (step 2, C-055):
// - On start the daemon listens on 127.0.0.1, port 0, and writes
//   <home>/.buttercup/cli/daemon.json = { pid, port, token } (mode 0600, folder 0700),
//   token = 32 random bytes, base64url.
// - Every request carries "Authorization: Bearer <token>" (GET / too); a request
//   with another Host than 127.0.0.1:<port>, or with an Origin header, is refused.
// - A request with "X-Bcup-Challenge: <hex>" gets "X-Bcup-Proof:
//   hex(HMAC-SHA256(token, 'bcup-cli-daemon-proof:' + challenge))", so the cli can
//   tell the daemon from whatever else holds the port before it sends anything secret.
// - POST / takes JSON { type, payload } and answers JSON; bodies over 1 MiB get 413.
// - Shutdown and TTL expiry delete daemon.json.
//
// LEGACY: the step 1 build (RSA + iocane messages on the fixed port 51020) still has
// dist/library/keys.js. The helpers speak its protocol so that the new tests fail on
// their own assertions there, not in setup. Delete with the old protocol.
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ENTRY = path.join(ROOT, "dist", "index.js");
export const LEGACY_PORT = 51020;
export const LEGACY = existsSync(path.join(ROOT, "dist", "library", "keys.js"));
export const PROOF_PREFIX = "bcup-cli-daemon-proof:";
export const MAX_BODY = 1024 * 1024;

/** Make a temporary home and point this process at it */
export function useTempHome() {
    const home = mkdtempSync(path.join(tmpdir(), "bcup-cli-test-"));
    const env = {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        SystemRoot: process.env.SystemRoot ?? ""
    };
    pointProcessAt(env);
    const configDir = path.join(home, ".buttercup", "cli");
    return {
        home,
        env,
        configDir,
        daemonFile: path.join(configDir, "daemon.json"),
        cleanup: () => rmSync(home, { recursive: true, force: true })
    };
}

function pointProcessAt(env) {
    process.env.HOME = env.HOME;
    process.env.USERPROFILE = env.USERPROFILE;
    process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
}

/** daemon.json as an object, or null when missing or unreadable */
export function readDaemonFile(home) {
    try {
        return JSON.parse(readFileSync(home.daemonFile, "utf8"));
    } catch {
        return null;
    }
}

export function daemonPort(home) {
    return LEGACY ? LEGACY_PORT : readDaemonFile(home)?.port;
}

export function daemonToken(home) {
    return readDaemonFile(home)?.token ?? "no-daemon-file-so-no-token";
}

export function authHeaders(home, extra = {}) {
    return { Authorization: `Bearer ${daemonToken(home)}`, ...extra };
}

export function expectedProof(token, challenge) {
    return createHmac("sha256", token).update(PROOF_PREFIX + challenge).digest("hex");
}

/** First IPv4 address of this machine that is not loopback, or null */
export function nonLoopbackIPv4() {
    for (const list of Object.values(networkInterfaces())) {
        for (const item of list ?? []) {
            if (item.family === "IPv4" && !item.internal) return item.address;
        }
    }
    return null;
}

/**
 * One HTTP request on a fresh connection (no keep-alive reuse).
 * Resolves { status, headers, body }, or { status: 0, error } when the request failed.
 */
export function rawRequest({ host = "127.0.0.1", port, method = "GET", urlPath = "/", headers = {}, body = null, timeoutMs = 5000 } = {}) {
    return new Promise((resolve) => {
        const req = request(
            { host, port, path: urlPath, method, headers, agent: false, timeout: timeoutMs },
            (res) => {
                const chunks = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("end", () =>
                    resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
                );
            }
        );
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", (error) => resolve({ status: 0, headers: {}, body: "", error: error.code ?? error.message }));
        if (body !== null) req.write(body);
        req.end();
    });
}

/** Send a daemon command; resolves the daemon's { status, payload?, error? } */
export async function send(home, type, payload) {
    const message = payload === undefined ? { type } : { type, payload };
    if (LEGACY) {
        pointProcessAt(home.env);
        const { getKeys } = await import(pathToFileURL(path.join(ROOT, "dist", "library", "keys.js")).href);
        const { sendMessage } = await import(pathToFileURL(path.join(ROOT, "dist", "client", "request.js")).href);
        return sendMessage(message, await getKeys());
    }
    const reply = await rawRequest({
        port: daemonPort(home),
        method: "POST",
        headers: authHeaders(home, { "Content-Type": "application/json" }),
        body: JSON.stringify(message),
        timeoutMs: 20000
    });
    if (reply.status !== 200) {
        throw new Error(`Daemon answered ${reply.status || reply.error}: ${reply.body}`);
    }
    return JSON.parse(reply.body);
}

export async function waitFor(check, timeoutMs, label) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for ${label}`);
}

export function pidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === "EPERM";
    }
}

/** Start the daemon as `bcup --daemon` would run it, with the test home */
export async function startDaemon(home, ttlMs = 60000) {
    const env = { ...home.env, TTL: `${ttlMs}` };
    if (LEGACY) {
        if ((await rawRequest({ port: LEGACY_PORT })).status !== 0) {
            throw new Error(`Port ${LEGACY_PORT} is in use: stop the running bcup daemon first`);
        }
        pointProcessAt(home.env);
        const { generateKeyPair, storeKeys } = await import(pathToFileURL(path.join(ROOT, "dist", "library", "keys.js")).href);
        const keyPair = await generateKeyPair();
        await storeKeys(keyPair);
        env.PUBLIC_KEY = keyPair.public;
        env.PRIVATE_KEY = keyPair.private;
    }
    const proc = spawn(process.execPath, [ENTRY, "--daemon"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    proc.stdout.on("data", (chunk) => (output += chunk));
    proc.stderr.on("data", (chunk) => (output += chunk));
    const exited = new Promise((resolve) => proc.on("exit", (code) => resolve(code)));
    await waitFor(
        async () => {
            if (proc.exitCode !== null) throw new Error(`Daemon exited with ${proc.exitCode}: ${output}`);
            if (LEGACY) return (await rawRequest({ port: LEGACY_PORT })).status === 200;
            const info = readDaemonFile(home);
            if (!info || info.pid !== proc.pid) return false;
            return (await rawRequest({ port: info.port, headers: authHeaders(home) })).status === 200;
        },
        10000,
        `daemon start (output: ${output})`
    );
    return {
        proc,
        exited,
        output: () => output,
        /** Resolves the exit code; rejects when the daemon is still running after timeoutMs */
        waitExit(timeoutMs = 5000) {
            let timer;
            const timeout = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`Daemon still running after ${timeoutMs} ms`)), timeoutMs);
            });
            return Promise.race([exited, timeout]).finally(() => clearTimeout(timer));
        },
        async stop() {
            if (proc.exitCode === null && proc.signalCode === null) proc.kill();
            await exited;
        }
    };
}

/** Stop a daemon the cli started itself, found through daemon.json */
export async function stopDaemonFromFile(home) {
    const info = readDaemonFile(home);
    if (!info || info.pid === process.pid || !pidAlive(info.pid)) return;
    await rawRequest({
        port: info.port,
        method: "POST",
        headers: authHeaders(home, { "Content-Type": "application/json" }),
        body: JSON.stringify({ type: "shutdown" })
    });
    try {
        await waitFor(async () => !pidAlive(info.pid), 5000, "daemon to exit");
    } catch {
        process.kill(info.pid);
    }
}

/** LEGACY only: a daemon the old cli launched (with the wrong home) cannot be addressed; kill it */
export function killStrayDaemons() {
    if (LEGACY && process.platform === "linux") spawnSync("pkill", ["-f", `${ENTRY} --daemon`]);
}

/** Run the cli with the test home; resolves { code, stdout, stderr } */
export function runCli(args, env, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, [ENTRY, ...args], {
            env: { ...env, FORCE_COLOR: "0", NO_COLOR: "1" },
            stdio: ["ignore", "pipe", "pipe"]
        });
        let stdout = "",
            stderr = "";
        proc.stdout.on("data", (chunk) => (stdout += chunk));
        proc.stderr.on("data", (chunk) => (stderr += chunk));
        const timer = setTimeout(() => {
            proc.kill();
            reject(new Error(`bcup ${args.join(" ")} timed out: ${stdout}${stderr}`));
        }, timeoutMs);
        proc.on("exit", (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
    });
}
