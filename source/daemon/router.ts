import { stopDaemon } from "./app.js";
import { renewTimer, stopTimer } from "./timer.js";
import {
    VaultNotFoundError,
    addVault,
    findSource,
    getVaultFacade,
    getVaultsList,
    lockAllVaults,
    lockVaults,
    removeAllVaults,
    removeVault,
    unlockVault
} from "./buttercup/vaultMgmt.js";
import {
    AddVaultPayload,
    AddVaultResponse,
    DaemonCommand,
    DaemonRequest,
    DaemonResponse,
    DaemonResponseStatus,
    ListSourcesResponse,
    LockSourcesPayload,
    RemoveSourcesPayload,
    UnlockSourcePayload,
    VaultContentsPayload,
    VaultContentsResponse,
    VaultDescription
} from "../types.js";

export async function handleCommand(request: DaemonRequest): Promise<DaemonResponse> {
    try {
        return await routeCommand(request);
    } catch (err) {
        const message = (err as Error).message;
        return {
            status: DaemonResponseStatus.Error,
            error: err instanceof VaultNotFoundError ? message : `Command failed: ${message}`
        };
    }
}

function error(message: string): DaemonResponse {
    return { status: DaemonResponseStatus.Error, error: message };
}

async function routeCommand(request: DaemonRequest): Promise<DaemonResponse> {
    renewTimer();
    const payload = (request.payload ?? {}) as object;
    switch (request.type) {
        case DaemonCommand.AddVault: {
            const source = await addVault(payload as AddVaultPayload);
            const resp: AddVaultResponse = { sourceID: source.id };
            return { status: DaemonResponseStatus.OK, payload: resp };
        }
        case DaemonCommand.GetVaultContents: {
            const source = await findSource(payload as VaultContentsPayload);
            if (!source) return error("No target found for vault contents");
            const facade = await getVaultFacade(source);
            return { status: DaemonResponseStatus.OK, payload: { vault: facade } as VaultContentsResponse };
        }
        case DaemonCommand.ListSources: {
            const sources = await getVaultsList();
            const resp: ListSourcesResponse = { sources };
            return { status: DaemonResponseStatus.OK, payload: resp };
        }
        case DaemonCommand.LockSources: {
            const { all, ...target } = payload as LockSourcesPayload;
            let items: Array<VaultDescription>;
            if (all) {
                items = await lockAllVaults();
            } else {
                const source = await findSource(target);
                if (!source) return error("No target specified for locking");
                items = await lockVaults([source.id]);
            }
            return {
                status: DaemonResponseStatus.OK,
                payload: {
                    lockedIDs: items.map(item => item.id),
                    lockedIndexes: items.map(item => item.index)
                }
            };
        }
        case DaemonCommand.RemoveSources: {
            const { all, ...target } = payload as RemoveSourcesPayload;
            let items: Array<VaultDescription>;
            if (all) {
                items = await removeAllVaults();
            } else {
                const source = await findSource(target);
                if (!source) return error("No target specified for removal");
                items = [await removeVault(source.id)];
            }
            return {
                status: DaemonResponseStatus.OK,
                payload: { removedIDs: items.map(item => item.id) }
            };
        }
        case DaemonCommand.Shutdown:
            stopTimer();
            // Answer first; the server closes every connection when it stops
            setTimeout(() => void stopDaemon(), 50);
            return { status: DaemonResponseStatus.OK };
        case DaemonCommand.UnlockSource: {
            const { masterPassword = null, ...target } = payload as UnlockSourcePayload;
            const source = await findSource(target);
            if (!source) return error("No target specified for unlocking");
            const vault = await unlockVault(source.id, masterPassword);
            return { status: DaemonResponseStatus.OK, payload: { vault } };
        }
        default:
            return error(`Invalid command: ${request.type}`);
    }
}
