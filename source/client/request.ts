// Talking to the daemon. Before a command is sent, the daemon must prove on the same
// TCP connection that it holds the token from daemon.json: after a daemon exits, any
// local user can take its port, and must not receive the next command (a master
// password, say). The token itself is worthless by then: it dies with the daemon.
import { randomBytes } from "node:crypto";
import { Agent, ClientRequestArgs, IncomingHttpHeaders, request as httpRequest } from "node:http";
import net from "node:net";
import { Duplex } from "node:stream";
import { DaemonInfo, proofMatches, readDaemonInfo } from "../library/daemonFile.js";
import {
    DAEMON_CHALLENGE_HEADER,
    DAEMON_PROBE_TIMEOUT,
    DAEMON_PROOF_HEADER,
    DAEMON_REQUEST_TIMEOUT
} from "../symbols.js";
import { DaemonRequest, DaemonResponse } from "../types.js";

const HOST = "127.0.0.1";

interface Reply {
    status: number;
    headers: IncomingHttpHeaders;
    body: string;
}

/** An agent that opens exactly one connection; any attempt at a second one fails */
class SingleConnectionAgent extends Agent {
    private opened = false;

    constructor() {
        super({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
    }

    override createConnection(options: ClientRequestArgs, callback?: (err: Error | null, stream: Duplex) => void): Duplex | null | undefined {
        if (this.opened) {
            // Node's agent checks the error first; the stream argument is never used
            callback?.(new Error("Daemon connection was closed between check and command"), undefined as unknown as Duplex);
            return undefined;
        }
        this.opened = true;
        return net.createConnection(options as net.NetConnectOpts);
    }
}

function send(agent: Agent, port: number, method: string, headers: Record<string, string>, body: string | null, timeoutMs: number): Promise<Reply> {
    return new Promise((resolve, reject) => {
        const req = httpRequest({ agent, host: HOST, port, path: "/", method, headers, timeout: timeoutMs }, res => {
            const chunks: Array<Buffer> = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
            res.on("error", reject);
        });
        req.on("timeout", () => req.destroy(new Error(`Daemon did not answer within ${timeoutMs} ms`)));
        req.on("error", reject);
        if (body !== null) req.write(body);
        req.end();
    });
}

/** Ask the daemon on this connection to prove it holds the token */
async function verify(agent: Agent, info: DaemonInfo): Promise<boolean> {
    const challenge = randomBytes(32).toString("hex");
    try {
        const reply = await send(agent, info.port, "GET", {
            Authorization: `Bearer ${info.token}`,
            [DAEMON_CHALLENGE_HEADER]: challenge
        }, null, DAEMON_PROBE_TIMEOUT);
        const proof = reply.headers[DAEMON_PROOF_HEADER];
        return reply.status === 200 && proofMatches(info.token, challenge, typeof proof === "string" ? proof : undefined);
    } catch {
        return false;
    }
}

/** True when daemon.json names a daemon that proves it holds the token */
export async function daemonRunning(): Promise<boolean> {
    const info = await readDaemonInfo();
    if (!info) return false;
    const agent = new SingleConnectionAgent();
    try {
        return await verify(agent, info);
    } finally {
        agent.destroy();
    }
}

export async function sendMessage(request: DaemonRequest): Promise<DaemonResponse> {
    const info = await readDaemonInfo();
    if (!info) {
        throw new Error("Daemon is not running");
    }
    const agent = new SingleConnectionAgent();
    try {
        if (!(await verify(agent, info))) {
            throw new Error("Daemon is not running, or could not prove it is ours");
        }
        const reply = await send(agent, info.port, "POST", {
            Authorization: `Bearer ${info.token}`,
            "Content-Type": "application/json"
        }, JSON.stringify(request), DAEMON_REQUEST_TIMEOUT);
        if (reply.status !== 200) {
            throw new Error(`Bad response from Daemon: ${reply.status}`);
        }
        return JSON.parse(reply.body) as DaemonResponse;
    } finally {
        agent.destroy();
    }
}
