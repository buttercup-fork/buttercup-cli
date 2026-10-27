import { daemonRunning } from "../client/request.js";
import { startDaemon, stopDaemon } from "./app.js";
import { startShutdownTimer } from "./timer.js";
import { initialise as initialiseBcup } from "./buttercup/vaultMgmt.js";
import { ensurePrivateConfigDirectory } from "../library/daemonFile.js";
import { DAEMON_EXIT_ALREADY_RUNNING, DAEMON_EXIT_NO_TTL } from "../symbols.js";

export async function boot() {
    const ttl = readTTL();
    // Only a daemon that proves it holds the token in daemon.json counts as running
    if (await daemonRunning()) {
        console.error("Already running");
        process.exit(DAEMON_EXIT_ALREADY_RUNNING);
    }
    await ensurePrivateConfigDirectory();
    initialiseBcup();
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        process.on(signal, () => {
            stopDaemon().finally(() => process.exit(0));
        });
    }
    await startDaemon();
    startShutdownTimer(ttl);
}

function readTTL(): number {
    const raw = process.env.TTL;
    if (!raw || !/^\d+$/.test(raw)) {
        console.error("Bad TTL");
        process.exit(DAEMON_EXIT_NO_TTL);
    }
    return parseInt(raw, 10);
}
