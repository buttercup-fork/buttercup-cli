// Test helpers: an isolated home folder and a daemon started with it.
// The cli's own launchDaemon() passes no HOME/USERPROFILE to the daemon, so tests
// never call it: they start the daemon themselves and point every process at a
// temporary home, so nothing touches the real ~/.buttercup/cli.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ENTRY = path.join(ROOT, "dist", "index.js");
export const DAEMON_PORT = 51020;

/** Make a temporary home and point this process at it (call before importing dist modules) */
export function useTempHome() {
    const home = mkdtempSync(path.join(tmpdir(), "bcup-cli-test-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    return {
        home,
        env: {
            PATH: process.env.PATH,
            HOME: home,
            USERPROFILE: home,
            XDG_CONFIG_HOME: path.join(home, ".config"),
            SystemRoot: process.env.SystemRoot ?? ""
        },
        cleanup: () => rmSync(home, { recursive: true, force: true })
    };
}

/** Raw HTTP to the daemon port: resolves { status, body }, or { status: 0 } when nothing listens */
export function rawRequest(method, body = null, headers = {}) {
    return new Promise((resolve) => {
        const req = request(
            { host: "127.0.0.1", port: DAEMON_PORT, path: "/", method, headers },
            (res) => {
                let data = "";
                res.on("data", (chunk) => (data += chunk));
                res.on("end", () => resolve({ status: res.statusCode, body: data }));
            }
        );
        req.on("error", () => resolve({ status: 0, body: "" }));
        if (body !== null) req.write(body);
        req.end();
    });
}

export async function portFree() {
    return (await rawRequest("GET")).status === 0;
}

async function waitFor(check, timeoutMs, label) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for ${label}`);
}

/** Start the daemon as `bcup --daemon` would run it, with the test home */
export async function startDaemon(env, keyPair, ttlMs = 60000) {
    if (!(await portFree())) {
        throw new Error(`Port ${DAEMON_PORT} is in use: stop the running bcup daemon first`);
    }
    const proc = spawn(process.execPath, [ENTRY, "--daemon"], {
        env: { ...env, PUBLIC_KEY: keyPair.public, PRIVATE_KEY: keyPair.private, TTL: `${ttlMs}` },
        stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    proc.stdout.on("data", (chunk) => (output += chunk));
    proc.stderr.on("data", (chunk) => (output += chunk));
    const exited = new Promise((resolve) => proc.on("exit", (code) => resolve(code)));
    await waitFor(async () => !(await portFree()), 10000, `daemon start (output: ${output})`);
    return {
        proc,
        exited,
        output: () => output,
        async stop() {
            if (proc.exitCode === null) proc.kill();
            await exited;
            await waitFor(portFree, 5000, "daemon port to close");
        }
    };
}

export async function waitForPortFree(timeoutMs = 5000) {
    await waitFor(portFree, timeoutMs, "daemon port to close");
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
