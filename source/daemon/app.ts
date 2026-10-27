// The daemon's HTTP server: 127.0.0.1 only, on a port the OS picks, and every request
// must carry the token from daemon.json (C-055). Order of checks: Host and Origin
// (DNS rebinding, browsers), then the token, then the body.
import { IncomingMessage, Server, ServerResponse, createServer } from "node:http";
import { AddressInfo } from "node:net";
import { handleCommand } from "./router.js";
import {
    generateToken,
    proofFor,
    removeDaemonInfo,
    tokensEqual,
    writeDaemonInfo
} from "../library/daemonFile.js";
import { DAEMON_CHALLENGE_HEADER, DAEMON_MAX_BODY, DAEMON_PROOF_HEADER } from "../symbols.js";
import { DaemonRequest } from "../types.js";

const HOST = "127.0.0.1";
/** Bytes of a refused request that are read and dropped, so the client sees the answer */
const DRAIN_LIMIT = 8 * DAEMON_MAX_BODY;

let __server: Server | null = null;
let __token = "";
let __stopping: Promise<void> | null = null;

export async function startDaemon(): Promise<void> {
    __token = generateToken();
    const server = createServer((req, res) => {
        handleRequest(server, req, res).catch(() => {
            if (!res.headersSent) answer(req, res, 500, { ok: false });
        });
    });
    server.headersTimeout = 10000;
    server.requestTimeout = 60000;
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, HOST, () => {
            server.off("error", reject);
            resolve();
        });
    });
    __server = server;
    const { port } = server.address() as AddressInfo;
    await writeDaemonInfo({ pid: process.pid, port, token: __token });
    console.log(`Listening on ${HOST}:${port}`);
}

/** Delete daemon.json, close the server and every connection, then exit */
export function stopDaemon(): Promise<void> {
    if (!__stopping) {
        __stopping = (async () => {
            console.log("Stopping daemon");
            try {
                await removeDaemonInfo(__token);
            } finally {
                __server?.close();
                __server?.closeAllConnections();
                // Nothing else should keep the process alive; make sure of it
                setTimeout(() => process.exit(0), 1000).unref();
            }
        })();
    }
    return __stopping;
}

async function handleRequest(server: Server, req: IncomingMessage, res: ServerResponse) {
    const { port } = server.address() as AddressInfo;
    if (req.headers.host !== `${HOST}:${port}` || req.headers.origin !== undefined) {
        return refuse(req, res, 403);
    }
    if (!hasToken(req)) {
        return refuse(req, res, 401);
    }
    const challenge = req.headers[DAEMON_CHALLENGE_HEADER];
    if (typeof challenge === "string" && /^[0-9a-f]{32,128}$/.test(challenge)) {
        res.setHeader(DAEMON_PROOF_HEADER, proofFor(__token, challenge));
    }
    if (req.url !== "/") {
        return refuse(req, res, 404);
    }
    if (req.method === "GET") {
        await drain(req);
        return answer(req, res, 200, { ok: true, type: "bcup-cli-daemon", ttl: process.env.TTL });
    }
    if (req.method !== "POST") {
        return refuse(req, res, 405);
    }
    const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") {
        return refuse(req, res, 415);
    }
    const body = await readBody(req);
    if (body === null) {
        return refuse(req, res, 413);
    }
    let request: DaemonRequest;
    try {
        request = JSON.parse(body) as DaemonRequest;
    } catch {
        return answer(req, res, 400, { ok: false });
    }
    if (!request || typeof request !== "object" || typeof request.type !== "string") {
        return answer(req, res, 400, { ok: false });
    }
    const response = await handleCommand(request);
    answer(req, res, 200, response);
}

function hasToken(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    return tokensEqual(header.slice("Bearer ".length), __token);
}

/** The body as text, or null when it is larger than DAEMON_MAX_BODY (the rest is drained) */
async function readBody(req: IncomingMessage): Promise<string | null> {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > DAEMON_MAX_BODY) {
        await drain(req);
        return null;
    }
    // Plain listeners, not `for await`: the drain below must take over the same stream
    return new Promise((resolve, reject) => {
        const chunks: Array<Buffer> = [];
        let size = 0;
        const onData = (chunk: Buffer) => {
            size += chunk.length;
            if (size <= DAEMON_MAX_BODY) {
                chunks.push(chunk);
                return;
            }
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            chunks.length = 0;
            drain(req, size).then(() => resolve(null), reject);
        };
        const onEnd = () => resolve(Buffer.concat(chunks).toString("utf8"));
        const onError = (err: Error) => reject(err);
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
    });
}

/** Read and drop the rest of a request, up to DRAIN_LIMIT; past that, cut the connection */
function drain(req: IncomingMessage, alreadyRead = 0): Promise<void> {
    return new Promise((resolve) => {
        if (req.readableEnded) return resolve();
        let size = alreadyRead;
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > DRAIN_LIMIT) {
                req.socket.destroy();
                resolve();
            }
        });
        req.on("end", () => resolve());
        req.on("error", () => resolve());
        req.on("close", () => resolve());
        req.resume();
    });
}

async function refuse(req: IncomingMessage, res: ServerResponse, status: number) {
    await drain(req);
    if (req.socket.destroyed) return;
    res.setHeader("Connection", "close");
    res.removeHeader(DAEMON_PROOF_HEADER);
    answer(req, res, status, { ok: false });
}

function answer(_req: IncomingMessage, res: ServerResponse, status: number, body: object) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(text),
        "Content-Type": "application/json"
    });
    res.end(text);
}
