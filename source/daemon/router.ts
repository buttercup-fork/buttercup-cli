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
import { getField, getOTP, resolveEnv, search } from "./buttercup/entries.js";
import * as edit from "./buttercup/edit.js";
import { exportVault, importFile } from "./buttercup/transfer.js";
import {
    AddVaultPayload,
    AddVaultResponse,
    DaemonCommand,
    EntryCreatePayload,
    EntryDeletePayload,
    EntryEditPayload,
    EntryMovePayload,
    EntrySetPayload,
    EntryUnsetPayload,
    EnvImportPayload,
    ExportVaultPayload,
    ImportFilePayload,
    GroupCreatePayload,
    GroupDeletePayload,
    GroupMovePayload,
    GroupRenamePayload,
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
    ResolveEnvPayload,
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
    if (request.renew !== false) renewTimer();
    const payload = (request.payload ?? {}) as object;
    switch (request.type) {
        case DaemonCommand.AddVault: {
            const source = await addVault(payload as AddVaultPayload);
            return ok({ sourceID: source.id } as AddVaultResponse);
        }
        case DaemonCommand.EntryCreate:
            return ok(await edit.entryCreate(payload as EntryCreatePayload));
        case DaemonCommand.EntryDelete:
            return ok(await edit.entryDelete(payload as EntryDeletePayload));
        case DaemonCommand.EntryEdit:
            return ok(await edit.entryEdit(payload as EntryEditPayload));
        case DaemonCommand.EntryMove:
            return ok(await edit.entryMove(payload as EntryMovePayload));
        case DaemonCommand.EntrySet:
            return ok(await edit.entrySet(payload as EntrySetPayload));
        case DaemonCommand.EntryUnset:
            return ok(await edit.entryUnset(payload as EntryUnsetPayload));
        case DaemonCommand.EnvImport:
            return ok(await edit.envImport(payload as EnvImportPayload));
        case DaemonCommand.ExportVault:
            return ok(await exportVault(payload as ExportVaultPayload));
        case DaemonCommand.ImportFile:
            return ok(await importFile(payload as ImportFilePayload));
        case DaemonCommand.GroupCreate:
            return ok(await edit.groupCreate(payload as GroupCreatePayload));
        case DaemonCommand.GroupDelete:
            return ok(await edit.groupDelete(payload as GroupDeletePayload));
        case DaemonCommand.GroupMove:
            return ok(await edit.groupMove(payload as GroupMovePayload));
        case DaemonCommand.GroupRename:
            return ok(await edit.groupRename(payload as GroupRenamePayload));
        case DaemonCommand.GetField:
            return ok(await getField(payload as GetFieldPayload));
        case DaemonCommand.GetOTP:
            return ok(await getOTP(payload as GetOTPPayload));
        case DaemonCommand.ResolveEnv:
            return ok(await resolveEnv(payload as ResolveEnvPayload));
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
