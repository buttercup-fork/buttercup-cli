import { stat } from "node:fs/promises";
import path from "node:path";
import {
    Credentials,
    Entry,
    ErrorCode as CoreErrorCode,
    Group,
    VaultSource,
    VaultSourceStatus,
    VaultManager,
    WebDAVDatasource,
    getErrorCode,
    init
} from "buttercup";
import { FileStorageInterface } from "./FileStorageInterface.js";
import { ensurePrivateConfigDirectory } from "../../library/daemonFile.js";
import { INSECURE_MESSAGE, parseWebDAVURL } from "../../library/webdav.js";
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

/** The HTTP status or network error code behind a (wrapped) WebDAV failure */
function remoteFailure(err: unknown): { status: number | null; code: string | null } {
    let current = err as { status?: unknown; code?: unknown; response?: { status?: unknown }; _cause?: unknown; cause?: unknown } | undefined;
    for (let depth = 0; current && depth < 8; depth++) {
        const status = typeof current.status === "number" ? current.status : current.response?.status;
        if (typeof status === "number") return { status, code: null };
        if (typeof current.code === "string" && /^E[A-Z_]+$/.test(current.code)) return { status: null, code: current.code };
        current = (current._cause ?? current.cause) as typeof current;
    }
    return { status: null, code: null };
}

/**
 * A WebDAV failure as a message for the user (C-059). The server's reply and the
 * request are never passed on; other errors come back unchanged.
 */
export function webdavError(err: unknown, where: string): unknown {
    const { status, code } = remoteFailure(err);
    if (status === 401 || status === 403) return new DaemonError(ErrorCode.Error, `WebDAV sign-in failed at ${where}`);
    if (status === 404) return new DaemonError(ErrorCode.NotFound, `No vault file at ${where}`);
    if (status !== null) return new DaemonError(ErrorCode.Error, `The WebDAV server at ${where} answered HTTP ${status}`);
    if (code !== null) return new DaemonError(ErrorCode.Error, `Could not reach the WebDAV server at ${where} (${code})`);
    return err;
}

/** Core's prefix when a source's stored credentials do not open with the master password */
const CREDENTIALS_DECRYPTION = "Failed decrypting credentials";

/**
 * A failed decryption as a message for the user (B-909); other errors come back
 * unchanged. A known vault's stored credentials are opened with the master password
 * before its file is read, so a failure there is a wrong password (desktop's rule). A
 * vault being added has no such step: its file can be damaged just as well.
 */
function passwordError(err: unknown, name: string, adding: boolean): unknown {
    if (!(err instanceof Error) || getErrorCode(err) !== CoreErrorCode.DecryptionFailed) return err;
    if (adding) return new DaemonError(ErrorCode.Error, `Could not open ${name}: wrong master password, or the file is damaged`);
    if (err.message.includes(CREDENTIALS_DECRYPTION)) return new DaemonError(ErrorCode.Error, `Wrong master password for ${name}`);
    return err;
}

const usage = (message: string) => new DaemonError(ErrorCode.Usage, message);

/** A file vault's credentials; B-706: creating never replaces an existing file */
async function fileCredentials(payload: AddVaultPayload, masterPassword: string): Promise<Credentials> {
    const filename = payload.path;
    if (typeof filename !== "string" || !path.isAbsolute(filename)) {
        throw usage("A vault path must be absolute");
    }
    const exists = await fileExists(filename);
    if (payload.initialise && exists) {
        throw new DaemonError(ErrorCode.Exists, `A file already exists at ${filename}: leave out --create to add it`);
    }
    if (!payload.initialise && !exists) {
        throw new DaemonError(ErrorCode.NotFound, `No vault file at ${filename}: use --create to make one`);
    }
    return Credentials.fromDatasource({ type: DatasourceType.File, path: filename }, masterPassword);
}

/**
 * A WebDAV vault's credentials (C-059). The URL is checked here again (plain http to
 * another computer only with allowInsecure), and the server is asked whether the file
 * exists before anything is written to it.
 */
async function webdavCredentials(payload: AddVaultPayload, masterPassword: string): Promise<{ creds: Credentials; where: string }> {
    if (typeof payload.url !== "string") throw usage("No WebDAV URL given");
    let location;
    try {
        location = parseWebDAVURL(payload.url);
    } catch (err) {
        throw usage((err as Error).message);
    }
    if (location.insecure && payload.allowInsecure !== true) throw usage(INSECURE_MESSAGE);
    const { username, password } = payload;
    const signIn = username !== undefined || password !== undefined;
    if (signIn && (typeof username !== "string" || username === "" || typeof password !== "string" || password === "")) {
        throw usage("A WebDAV sign-in needs both a username and a password");
    }
    const config = {
        type: DatasourceType.WebDAV,
        endpoint: location.endpoint,
        path: location.path,
        ...(signIn ? { username, password } : {}),
        // Read by core from B-684 on; the cli checked it above either way
        ...(location.insecure ? { allowInsecure: true } : {})
    };
    const creds = Credentials.fromDatasource(config, masterPassword);
    const where = `${location.endpoint}${location.path}`;
    let exists: boolean;
    try {
        exists = await new WebDAVDatasource(creds).client.exists(location.path);
    } catch (err) {
        throw webdavError(err, where);
    }
    if (payload.initialise && exists) {
        throw new DaemonError(ErrorCode.Exists, `A file already exists at ${where}: leave out --create to add it`);
    }
    if (!payload.initialise && !exists) {
        throw new DaemonError(ErrorCode.NotFound, `No vault file at ${where}: use --create to make one`);
    }
    return { creds, where };
}

export async function addVault(payload: AddVaultPayload): Promise<VaultSource> {
    const { type, masterPassword, name, initialise } = payload;
    if (type !== DatasourceType.File && type !== DatasourceType.WebDAV) {
        throw usage(`Invalid datasource type: ${type}`);
    }
    if (typeof name !== "string" || name.trim() === "" || name.includes("/")) {
        throw usage("A vault name must not be empty or contain '/'");
    }
    if (typeof masterPassword !== "string" || masterPassword.length === 0) {
        throw usage("No password provided");
    }
    const manager = await getVaultManager();
    if (manager.sources.some(source => source.name === name)) {
        throw new DaemonError(ErrorCode.Exists, `A vault named ${name} already exists`);
    }
    const { creds, where } =
        type === DatasourceType.WebDAV
            ? await webdavCredentials(payload, masterPassword)
            : { creds: await fileCredentials(payload, masterPassword), where: null };
    const credStr = await creds.toSecureString();
    const source = new VaultSource(name, type, credStr);
    await manager.addSource(source);
    try {
        await source.unlock(creds, initialise ? { initialiseRemote: true } : {});
    } catch (err) {
        // B-703: a vault that cannot be opened or created does not stay in the list
        await manager.removeSource(source.id);
        const failure = where === null ? err : webdavError(err, where);
        throw passwordError(failure, where ?? payload.path ?? name, true);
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
    try {
        await source.unlock(Credentials.fromPassword(masterPassword));
    } catch (err) {
        const failure = source.type === DatasourceType.WebDAV ? webdavError(err, source.name) : err;
        throw passwordError(failure, source.name, false);
    }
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
