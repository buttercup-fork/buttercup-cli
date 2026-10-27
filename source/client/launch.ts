import path from "node:path";
import childProcess from "node:child_process";
import { fileURLToPath } from "node:url";
import ms, { StringValue } from "ms";
import { getDaemonTTL } from "../library/config.js";
import { daemonRunning } from "./request.js";

const WAIT_CHECK = 100;
const WAIT_MAX = 10000;
/** What the daemon needs from our environment: where the user's home and config are */
const PASSED_ENV = ["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "SystemRoot", "TMPDIR", "TEMP", "TMP"];

export async function launchDaemon() {
    if (await daemonRunning()) return;
    const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../index.js");
    const env: NodeJS.ProcessEnv = { TTL: `${ms(getDaemonTTL() as StringValue)}` };
    for (const name of PASSED_ENV) {
        if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    // The Node running this cli, not whichever `node` is first on PATH. The daemon
    // makes its own token and writes daemon.json once it listens.
    const proc = childProcess.spawn(process.execPath, [entry, "--daemon"], {
        detached: true,
        env,
        stdio: "ignore",
        windowsHide: true
    });
    proc.unref();
    await waitForDaemon();
}

async function waitForDaemon() {
    const started = Date.now();
    while (!(await daemonRunning())) {
        if (Date.now() - started > WAIT_MAX) {
            throw new Error(`Timed-out after ${WAIT_MAX}ms waiting for daemon to launch`);
        }
        await new Promise<void>(resolve => setTimeout(resolve, WAIT_CHECK));
    }
}
