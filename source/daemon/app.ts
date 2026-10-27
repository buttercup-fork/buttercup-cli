import type { Server } from "node:http";
import express, { Request, Response } from "express";
import { handleCommand } from "./router.js";
import { handleAuth } from "./auth.js";
import { DAEMON_PORT } from "../symbols.js";

let __server: Server | null = null;

export async function startDaemon() {
    const app = express();
    app.use(express.text({
        limit: "100mb"
    }));
    app.get("/", (_req: Request, res: Response) => {
        res
            .status(200)
            .set("Content-Type", "application/json")
            .send(JSON.stringify({
                ok: true,
                type: "bcup-cli-daemon",
                ttl: process.env.TTL
            }));
    });
    app.post("/", handleAuth, handleCommand);
    // Express 5 passes a listen error to this callback; throw it so the daemon
    // still exits as it did with Express 4's unhandled "error" event
    __server = app.listen(DAEMON_PORT, (error?: Error) => {
        if (error) throw error;
        console.log(`Listening on ${DAEMON_PORT}`);
    });
}

export async function stopDaemon() {
    console.log("Stopping daemon");
    __server?.close();
    // close() keeps open keep-alive connections, and the daemon would answer on them
    __server?.closeAllConnections();
}
