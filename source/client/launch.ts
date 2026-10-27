import path from "node:path";
import childProcess from "node:child_process";
import { fileURLToPath } from "node:url";
import ms, { StringValue } from "ms";
import { getDaemonTTL } from "../library/config.js";
import { generateKeyPair, storeKeys } from "../library/keys.js";
import { daemonRunning } from "./request.js";

const WAIT_CHECK = 100;
const WAIT_MAX = 2000;

export async function launchDaemon() {
    const running = await daemonRunning();
    if (running) return;
    // Prepare encryption/keys
    const keyPair = await generateKeyPair();
    await storeKeys(keyPair);
    // Prepare process
    const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../index.js");
    // The Node running this cli, not whichever `node` is first on PATH
    const proc = childProcess.spawn(process.execPath, [entry, "--daemon"], {
        detached: true,
        env: {
            PATH: process.env.PATH,
            PUBLIC_KEY: keyPair.public,
            PRIVATE_KEY: keyPair.private,
            TTL: `${ms(getDaemonTTL() as StringValue)}`
        },
        stdio: "inherit", // debugging
        windowsHide: true
    });
    // Detach
    proc.unref();
    // Wait for daemon
    await waitForDaemon();
}

async function waitForDaemon(startTime = Date.now()) {
    const running = await daemonRunning();
    if (running) return;
    const waitTime = Date.now() - startTime;
    if (waitTime > WAIT_MAX) {
        throw new Error(`Timed-out after ${WAIT_MAX}ms waiting for daemon to launch`);
    }
    await new Promise<void>(resolve => {
        setTimeout(resolve, WAIT_CHECK);
    });
    await waitForDaemon(startTime);
}
