import { stopDaemon } from "./app.js";
import { renewTimer, stopTimer } from "./timer.js";
import {
    DaemonError,
    addVault,
    getVaultsList,
    listTree,
    lockAllVaults,
    lockVault,
    removeAllVaults,
    removeVault,
    unlockVault
} from "./buttercup/vaultMgmt.js";
import { getField, getOTP, search } from "./buttercup/entries.js";
import {
    AddVaultPayload,
    AddVaultResponse,
    DaemonCommand,
    DaemonRequest,
    DaemonResponse,
    DaemonResponseStatus,
    ErrorCode,
    GetFieldPayload,
    GetOTPPayload,
    ListSourcesResponse,
    ListTreePayload,
    LockSourcesPayload,
    LockSourcesResponse,
    RemoveSourcesPayload,
    RemoveSourcesResponse,
    SearchPayload,
    UnlockSourcePayload,
    VaultDescription
} from "../types.js";

export async function handleCommand(request: DaemonRequest): Promise<DaemonResponse> {
    try {
        return await routeCommand(request);
    } catch (err) {
        if (err instanceof DaemonError) {
            return { status: DaemonResponseStatus.Error, code: err.code, error: err.message };
        }
        return {
            status: DaemonResponseStatus.Error,
            code: ErrorCode.Error,
            error: `Command failed: ${(err as Error).message}`
        };
    }
}

function ok(payload?: DaemonResponse["payload"]): DaemonResponse {
    return payload === undefined ? { status: DaemonResponseStatus.OK } : { status: DaemonResponseStatus.OK, payload };
}

async function routeCommand(request: DaemonRequest): Promise<DaemonResponse> {
    renewTimer();
    const payload = (request.payload ?? {}) as object;
    switch (request.type) {
        case DaemonCommand.AddVault: {
            const source = await addVault(payload as AddVaultPayload);
            return ok({ sourceID: source.id } as AddVaultResponse);
        }
        case DaemonCommand.GetField:
            return ok(await getField(payload as GetFieldPayload));
        case DaemonCommand.GetOTP:
            return ok(await getOTP(payload as GetOTPPayload));
        case DaemonCommand.Search:
            return ok(await search(payload as SearchPayload));
        case DaemonCommand.ListSources:
            return ok({ sources: await getVaultsList() } as ListSourcesResponse);
        case DaemonCommand.ListTree: {
            const { id, path = [] } = payload as ListTreePayload;
            if (!Array.isArray(path) || path.some(part => typeof part !== "string")) {
                throw new DaemonError(ErrorCode.Usage, "path must be a list of group titles");
            }
            return ok(await listTree(id, path));
        }
        case DaemonCommand.LockSources: {
            const { all, id } = payload as LockSourcesPayload;
            const items: Array<VaultDescription> = all ? await lockAllVaults() : [await lockVault(id as string)];
            return ok({ lockedIDs: items.map(item => item.id) } as LockSourcesResponse);
        }
        case DaemonCommand.RemoveSources: {
            const { all, id } = payload as RemoveSourcesPayload;
            const items = all ? await removeAllVaults() : [await removeVault(id as string)];
            return ok({ removedIDs: items.map(item => item.id) } as RemoveSourcesResponse);
        }
        case DaemonCommand.Shutdown:
            stopTimer();
            // Answer first; the server closes every connection when it stops
            setTimeout(() => void stopDaemon(), 50);
            return ok();
        case DaemonCommand.UnlockSource: {
            const { id, masterPassword = null } = payload as UnlockSourcePayload;
            return ok({ vault: await unlockVault(id as string, masterPassword) });
        }
        default:
            return {
                status: DaemonResponseStatus.Error,
                code: ErrorCode.Usage,
                error: `Invalid command: ${request.type}`
            };
    }
}
