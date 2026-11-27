import { launchDaemon } from "../client/launch.js";
import { daemonRunning, sendMessage } from "../client/request.js";
import { CliError } from "./errors.js";
import { safeText } from "../library/terminal.js";
import {
    DaemonCommand,
    DaemonRequest,
    DaemonResponseStatus,
    ErrorCode,
    ListSourcesResponse,
    VaultDescription
} from "../types.js";

/** Send a command, starting the daemon if needed; a failed command becomes a CliError */
export async function call<T>(type: DaemonCommand, payload?: DaemonRequest["payload"]): Promise<T> {
    await launchDaemon();
    const response = await sendMessage(payload === undefined ? { type } : { type, payload });
    if (response.status !== DaemonResponseStatus.OK) {
        // The daemon's messages quote titles from the vault (B-843)
        throw new CliError(response.code ?? ErrorCode.Error, safeText(response.error ?? "Unknown error"));
    }
    return response.payload as T;
}

export async function listVaults(): Promise<Array<VaultDescription>> {
    const { sources } = await call<ListSourcesResponse>(DaemonCommand.ListSources, { locked: true, unlocked: true });
    return sources;
}

export { daemonRunning };
