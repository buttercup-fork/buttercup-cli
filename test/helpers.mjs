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
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ENTRY = path.join(ROOT, "dist", "index.js");
/** The fixed port up to step 1 (inside Windows' dynamic range, B-704) */
export const OLD_FIXED_PORT = 51020;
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
    process.env.HOME = env.HOME;
    process.env.USERPROFILE = env.USERPROFILE;
    process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
    const configDir = path.join(home, ".buttercup", "cli");
    return {
        home,
        env,
        configDir,
        daemonFile: path.join(configDir, "daemon.json"),
        cleanup: () => rmSync(home, { recursive: true, force: true })
    };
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
    return readDaemonFile(home)?.port;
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

/**
 * Is the process still running? A zombie counts as exited: in the CI container PID 1
 * (`tail -f /dev/null`) never reaps, so a daemon the cli detached stays a zombie after
 * it exits, and kill(pid, 0) still succeeds on it.
 */
export function pidAlive(pid) {
    try {
        process.kill(pid, 0);
    } catch (error) {
        return error.code === "EPERM";
    }
    if (process.platform === "linux") {
        try {
            // /proc/<pid>/stat: "pid (comm) state ..."; comm may contain spaces or ")"
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
            return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
        } catch {
            return false;
        }
    }
    return true;
}

/** Start the daemon as `bcup --daemon` would run it, with the test home */
export async function startDaemon(home, ttlMs = 60000) {
    const env = { ...home.env, TTL: `${ttlMs}` };
    const proc = spawn(process.execPath, [ENTRY, "--daemon"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    proc.stdout.on("data", (chunk) => (output += chunk));
    proc.stderr.on("data", (chunk) => (output += chunk));
    const exited = new Promise((resolve) => proc.on("exit", (code) => resolve(code)));
    await waitFor(
        async () => {
            if (proc.exitCode !== null) throw new Error(`Daemon exited with ${proc.exitCode}: ${output}`);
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

/**
 * Write a vault file with core directly (no cli command creates entries yet):
 * groups "Email" (entry "GitHub" with username, password, URL, notes and an OTP URI),
 * and two root groups both titled "Dup". Returns the secret values for leak checks.
 * extend(vault), when given, adds more before the save; what it returns is merged in.
 */
export async function makeFixtureVault(filename, password, extend = null) {
    const { Credentials, FileDatasource, Vault, init } = await import("buttercup");
    init();
    const secrets = {
        password: "fixture-secret-password-7Q2",
        notes: "fixture secret note 9XK",
        otp: "otpauth://totp/GitHub:octo?secret=JBSWY3DPEHPK3PXP&issuer=GitHub"
    };
    const vault = Vault.createWithDefaults();
    const email = vault.createGroup("Email");
    email
        .createEntry("GitHub")
        .setProperty("username", "octo")
        .setProperty("password", secrets.password)
        .setProperty("URL", "https://github.com")
        .setProperty("notes", secrets.notes)
        .setProperty("otp", secrets.otp);
    const dupA = vault.createGroup("Dup");
    const dupB = vault.createGroup("Dup");
    const extra = extend ? extend(vault) : {};
    const datasource = new FileDatasource(Credentials.fromDatasource({ type: "file", path: filename }, password));
    await datasource.save(vault.format.history, Credentials.fromPassword(password));
    return { secrets, emailID: email.id, githubID: email.getEntries()[0].id, dupIDs: [dupA.id, dupB.id], ...extra };
}

/** Load a vault file with core directly (not through the daemon): what was saved to disk */
export async function readVaultFile(filename, password) {
    const { Credentials, FileDatasource, Vault, init } = await import("buttercup");
    init();
    const datasource = new FileDatasource(Credentials.fromDatasource({ type: "file", path: filename }, password));
    const { Format, history } = await datasource.load(Credentials.fromPassword(password));
    return Vault.createFromHistory(history, Format);
}

/** A group by titles from the vault root, or null */
export function groupAt(vault, titles) {
    let group = null;
    let children = vault.getGroups();
    for (const title of titles) {
        group = children.find((child) => child.getTitle() === title) ?? null;
        if (!group) return null;
        children = group.getGroups();
    }
    return group;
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

/**
 * Run the cli with the test home; resolves { code, stdout, stderr }.
 * options: { input } is written to stdin (otherwise stdin is empty and closed), { cwd }.
 */
export function runCli(args, env, options = {}) {
    const { input = null, cwd = undefined, timeoutMs = 20000 } = typeof options === "number" ? { timeoutMs: options } : options;
    return new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, [ENTRY, ...args], {
            cwd,
            env: { ...env, FORCE_COLOR: "0", NO_COLOR: "1" },
            stdio: ["pipe", "pipe", "pipe"]
        });
        proc.stdin.on("error", () => {});
        proc.stdin.end(input ?? "");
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

/**
 * A small WebDAV server for the step 4a tests (C-059): GET, PUT, PROPFIND (Depth 0),
 * MKCOL and DELETE on files kept in memory, with Basic sign-in when a username is
 * given. Every request is logged, so a test can prove that nothing reached it.
 * options: { host = "127.0.0.1", username, password, intercept(req, res, urlPath) -> true
 * when it answered the request itself (a redirect, a very large file) }
 * Resolves { url, port, files: Map<path, Buffer>, requests: [{ method, path, auth }], close }.
 */
export async function startWebDAVServer({ host = "127.0.0.1", username = null, password = null, intercept = null } = {}) {
    const { createServer } = await import("node:http");
    const files = new Map();
    const dirs = new Set(["/"]);
    const requests = [];
    const expected = username === null ? null : `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    const server = createServer((req, res) => {
        const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
        requests.push({ method: req.method, path: urlPath, auth: req.headers.authorization ?? null });
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
            if (intercept && intercept(req, res, urlPath)) return;
            if (expected !== null && req.headers.authorization !== expected) {
                res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' }).end("sign-in reply body");
                return;
            }
            const clean = urlPath.length > 1 ? urlPath.replace(/\/$/, "") : urlPath;
            switch (req.method) {
                case "GET":
                    if (!files.has(clean)) return res.writeHead(404).end();
                    return res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(files.get(clean));
                case "PUT":
                    files.set(clean, Buffer.concat(chunks));
                    return res.writeHead(201).end();
                case "DELETE":
                    files.delete(clean);
                    return res.writeHead(204).end();
                case "MKCOL":
                    dirs.add(clean);
                    return res.writeHead(201).end();
                case "PROPFIND": {
                    const isFile = files.has(clean);
                    if (!isFile && !dirs.has(clean)) return res.writeHead(404).end();
                    const props = isFile
                        ? `<d:getcontentlength>${files.get(clean).length}</d:getcontentlength><d:resourcetype/>`
                        : "<d:resourcetype><d:collection/></d:resourcetype>";
                    const body =
                        '<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response>' +
                        `<d:href>${encodeURI(clean)}</d:href><d:propstat><d:prop>` +
                        `<d:getlastmodified>Tue, 28 Oct 2026 00:00:00 GMT</d:getlastmodified>${props}` +
                        "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
                    return res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(body);
                }
                default:
                    return res.writeHead(405).end();
            }
        });
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, host, resolve);
    });
    const { port } = server.address();
    return {
        url: `http://${host}:${port}`,
        port,
        files,
        requests,
        close: () => new Promise((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
        })
    };
}
