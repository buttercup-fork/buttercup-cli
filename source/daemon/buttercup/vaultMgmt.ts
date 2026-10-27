import path from "node:path";
import {
    Credentials,
    VaultFacade,
    VaultSource,
    VaultSourceStatus,
    VaultManager,
    createVaultFacade,
    init
} from "buttercup";
import { FileStorageInterface } from "./FileStorageInterface.js";
import { ensurePrivateConfigDirectory } from "../../library/daemonFile.js";
import { AddVaultPayload, DatasourceType, UUID, VaultDescription } from "../../types.js";

let __vaultManager: VaultManager;

export const initialise = init;

/** A vault id, index or name that matches nothing; its message goes to the cli as is */
export class VaultNotFoundError extends Error {}

export interface SourceTarget {
    id?: UUID;
    index?: number;
    vault?: string;
}

export async function addVault(payload: AddVaultPayload): Promise<VaultSource> {
    const { type, masterPassword, name, initialise } = payload;
    if (type !== DatasourceType.File) {
        throw new Error(`Invalid datasource type: ${type}`);
    }
    const manager = await getVaultManager();
    const creds = Credentials.fromDatasource({ type, path: payload.path }, masterPassword);
    const credStr = await creds.toSecureString();
    const source = new VaultSource(name, type, credStr);
    await manager.addSource(source);
    try {
        await source.unlock(creds, initialise ? { initialiseRemote: true } : {});
    } catch (err) {
        // B-703: a vault that cannot be opened or created does not stay in the list
        await manager.removeSource(source.id);
        throw err;
    }
    return source;
}

/**
 * The vault a target names, by id, then index, then name. Null when the target names
 * none; throws VaultNotFoundError when it names one that does not exist (B-702).
 */
export async function findSource(target: SourceTarget): Promise<VaultSource | null> {
    const manager = await getVaultManager();
    const { id, index, vault } = target;
    if (typeof id === "string" && id.length > 0) {
        const source = manager.getSourceForID(id);
        if (!source) throw new VaultNotFoundError(`No vault with id ${id}`);
        return source;
    }
    if (typeof index === "number" && Number.isInteger(index) && index >= 0) {
        const source = manager.sources[index];
        if (!source) throw new VaultNotFoundError(`No vault at index ${index}`);
        return source;
    }
    if (typeof vault === "string" && vault.length > 0) {
        const source = manager.sources.find(src => src.name === vault);
        if (!source) throw new VaultNotFoundError(`No vault named ${vault}`);
        return source;
    }
    return null;
}

export async function getVaultFacade(source: VaultSource): Promise<VaultFacade> {
    if (source.status !== VaultSourceStatus.Unlocked) {
        throw new Error(`Source not unlocked: ${source.id}`);
    }
    return createVaultFacade(source.vault);
}

export async function getVaultManager(): Promise<VaultManager> {
    if (!__vaultManager) {
        const configDir = await ensurePrivateConfigDirectory();
        __vaultManager = new VaultManager({
            cacheStorage: new FileStorageInterface(path.join(configDir, "cache.json")),
            sourceStorage: new FileStorageInterface(path.join(configDir, "sources.json"))
        });
        await __vaultManager.rehydrate();
    }
    return __vaultManager;
}

export async function getVaultsList(): Promise<Array<VaultDescription>> {
    const manager = await getVaultManager();
    return manager.sources.map((source: VaultSource) => sourceToDescription(source, manager.sources));
}

export async function lockAllVaults(): Promise<Array<VaultDescription>> {
    const manager = await getVaultManager();
    const unlocked = manager.unlockedSources;
    await Promise.all(unlocked.map((source: VaultSource) => source.lock()));
    return unlocked.map((source: VaultSource) => sourceToDescription(source, manager.sources));
}

/** Lock the given vaults (B-700: this used to only list them); a locked vault stays as it is */
export async function lockVaults(ids: Array<UUID>): Promise<Array<VaultDescription>> {
    const manager = await getVaultManager();
    const targets = ids.map(id => {
        const source = manager.getSourceForID(id);
        if (!source) throw new VaultNotFoundError(`No vault with id ${id}`);
        return source;
    });
    await Promise.all(
        targets
            .filter(source => source.status === VaultSourceStatus.Unlocked)
            .map(source => source.lock())
    );
    return targets.map((source: VaultSource) => sourceToDescription(source, manager.sources));
}

export async function removeAllVaults(): Promise<Array<VaultDescription>> {
    const manager = await getVaultManager();
    const descs = manager.sources.map(source => sourceToDescription(source, manager.sources));
    for (const desc of descs) {
        await manager.removeSource(desc.id);
    }
    return descs;
}

export async function removeVault(id: UUID): Promise<VaultDescription> {
    const manager = await getVaultManager();
    const source = manager.getSourceForID(id);
    if (!source) throw new VaultNotFoundError(`No vault with id ${id}`);
    const desc = sourceToDescription(source, manager.sources);
    await manager.removeSource(id);
    return desc;
}

function sourceToDescription(source: VaultSource, sources: Array<VaultSource>): VaultDescription {
    return {
        id: source.id,
        index: sources.findIndex(item => item.id === source.id),
        name: source.name,
        order: source.order,
        status: source.status,
        type: source.type as DatasourceType
    };
}

export async function unlockVault(id: UUID, masterPassword: string | null): Promise<VaultDescription> {
    if (!masterPassword) {
        throw new Error("Cannot unlock: No password provided");
    }
    const manager = await getVaultManager();
    const source = manager.getSourceForID(id);
    if (!source) throw new VaultNotFoundError(`No vault with id ${id}`);
    if (source.status === VaultSourceStatus.Unlocked) {
        throw new Error(`Vault is already unlocked: ${id}`);
    }
    await source.unlock(Credentials.fromPassword(masterPassword));
    return sourceToDescription(source, manager.sources);
}
