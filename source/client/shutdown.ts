import { daemonRunning, sendMessage } from "./request.js";
import { getKeys } from "../library/keys.js";
import { DaemonCommand } from "../types.js";

export async function shutdown() {
    const running = await daemonRunning();
    if (!running) {
        console.log("Daemon isn't running");
        return;
    }
    const keys = await getKeys();
    await sendMessage({
        type: DaemonCommand.Shutdown
    }, keys);
    console.log("Sent shutdown command");
}
