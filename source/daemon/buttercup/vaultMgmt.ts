import { stat } from "node:fs/promises";
import path from "node:path";
import {
    Credentials,
    Entry,
    Group,
    VaultSource,
    VaultSourceStatus,
    VaultManager,
    init
} from "buttercup";
import { FileStorageInterface } from "./FileStorageInterface.js";
import { ensurePrivateConfigDirectory } from "../../library/daemonFile.js";
import {
    AddVaultPayload,
    DatasourceType,
    EntrySummary,
    ErrorCode,
    GroupTree,
    ListTreeResponse,
    UUID,
    VaultDescription
} from "../../types.js";

let __vaultManager: VaultManager;

export const initialise = init;

/** A failure the cli should see with its code and message as they are */
export class DaemonError extends Error {
    code: ErrorCode;

    constructor(code: ErrorCode, message: string) {
        super(message);
        this.code = code;
    }
}

const notFound = (id: UUID) => new DaemonError(ErrorCode.NotFound, `No vault with id ${id}`);

async function fileExists(filename: string): Promise<boolean> {
    try {
        await stat(filename);
        return true;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw err;
    }
}

export async function addVault(payload: AddVaultPayload): Promise<VaultSource> {
    const { type, masterPassword, name, initialise } = payload;
    if (type !== DatasourceType.File) {
        throw new DaemonError(ErrorCode.Usage, `Invalid datasource type: ${type}`);
    }
    if (typeof name !== "string" || name.trim() === "" || name.includes("/")) {
        throw new DaemonError(ErrorCode.Usage, "A vault name must not be empty or contain '/'");
    }
    const filename = payload.path;
    if (typeof filename !== "string" || !path.isAbsolute(filename)) {
        throw new DaemonError(ErrorCode.Usage, "A vault path must be absolute");
    }
    if (typeof masterPassword !== "string" || masterPassword.length === 0) {
        throw new DaemonError(ErrorCode.Usage, "No password provided");
    }
    const manager = await getVaultManager();
    if (manager.sources.some(source => source.name === name)) {
        throw new DaemonError(ErrorCode.Exists, `A vault named ${name} already exists`);
    }
    // B-706: creating a vault must never replace an existing file
    const exists = await fileExists(filename);
    if (initialise && exists) {
        throw new DaemonError(ErrorCode.Exists, `A file already exists at ${filename}: leave out --create to add it`);
    }
    if (!initialise && !exists) {
        throw new DaemonError(ErrorCode.NotFound, `No vault file at ${filename}: use --create to make one`);
    }
    const creds = Credentials.fromDatasource({ type, path: filename }, masterPassword);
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

/** The vault with this id; throws not_found (B-702) */
export async function getSource(id: UUID | undefined): Promise<VaultSource> {
    if (typeof id !== "string" || id.length === 0) {
        throw new DaemonError(ErrorCode.Usage, "No vault id given");
    }
    const manager = await getVaultManager();
    const source = manager.getSourceForID(id);
    if (!source) throw notFound(id);
    return source;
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

/** Lock one vault (B-700); a locked vault stays as it is */
export async function lockVault(id: UUID): Promise<VaultDescription> {
    const manager = await getVaultManager();
    const source = await getSource(id);
    if (source.status === VaultSourceStatus.Unlocked) {
        await source.lock();
    }
    return sourceToDescription(source, manager.sources);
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
    const source = await getSource(id);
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
        throw new DaemonError(ErrorCode.Usage, "Cannot unlock: No password provided");
    }
    const manager = await getVaultManager();
    const source = await getSource(id);
    if (source.status === VaultSourceStatus.Unlocked) {
        throw new DaemonError(ErrorCode.Error, `Vault is already unlocked: ${source.name}`);
    }
    await source.unlock(Credentials.fromPassword(masterPassword));
    return sourceToDescription(source, manager.sources);
}

/** Only these entry fields leave the daemon for list and search (C-058) */
export function summariseEntry(entry: Entry): EntrySummary {
    return {
        id: entry.id,
        title: entry.getProperty("title") ?? "",
        type: entry.getAttribute(Entry.Attributes.FacadeType) ?? "login",
        username: entry.getProperty("username") ?? null,
        url: entry.getProperty("URL") ?? entry.getProperty("url") ?? null
    };
}

function groupTree(group: Group): GroupTree {
    return {
        id: group.id,
        title: group.getTitle(),
        groups: group.getGroups().map(groupTree),
        entries: group.getEntries().map(summariseEntry)
    };
}

/** The vault with this id, which must be unlocked */
export async function getUnlockedSource(id: UUID | undefined): Promise<VaultSource> {
    const source = await getSource(id);
    if (source.status !== VaultSourceStatus.Unlocked || !source.vault) {
        throw new DaemonError(ErrorCode.Locked, `Vault is locked: ${source.name}`);
    }
    return source;
}

/** The group a path of titles names (null for the vault root): exactly one match per step */
export function walkGroups(source: VaultSource, groupPath: Array<string>): Group | null {
    let group: Group | null = null;
    let children: Array<Group> = source.vault!.getGroups();
    const walked: Array<string> = [];
    for (const title of groupPath) {
        walked.push(title);
        const matches = children.filter(child => child.getTitle() === title);
        const where = `${source.name}/${walked.join("/")}`;
        if (matches.length === 0) {
            throw new DaemonError(ErrorCode.NotFound, `No group ${where}`);
        }
        if (matches.length > 1) {
            throw new DaemonError(
                ErrorCode.Ambiguous,
                `Several groups match ${where}: ${matches.map(match => match.id).join(", ")}`
            );
        }
        group = matches[0];
        children = group.getGroups();
    }
    return group;
}

/** The tree under a group path (titles from the root), with no secret values */
export async function listTree(id: UUID, groupPath: Array<string> = []): Promise<ListTreeResponse> {
    const source = await getUnlockedSource(id);
    const group = walkGroups(source, groupPath);
    const children = group ? group.getGroups() : source.vault!.getGroups();
    return {
        vault: { id: source.id, name: source.name },
        group: group ? { id: group.id, title: group.getTitle() } : null,
        groups: children.map(groupTree),
        entries: group ? group.getEntries().map(summariseEntry) : []
    };
}
