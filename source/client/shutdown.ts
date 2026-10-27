import { daemonRunning, sendMessage } from "./request.js";
import { DaemonCommand } from "../types.js";

export async function shutdown() {
    if (!(await daemonRunning())) {
        console.log("Daemon isn't running");
        return;
    }
    await sendMessage({ type: DaemonCommand.Shutdown });
    console.log("Sent shutdown command");
}
