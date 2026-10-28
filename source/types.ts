import { VaultSourceID, VaultSourceStatus } from "buttercup";

export type UUID = string;

export enum DaemonCommand {
    AddVault = "add-vault",
    ListSources = "list-sources",
    ListTree = "list-tree",
    LockSources = "lock-sources",
    RemoveSources = "remove-sources",
    Shutdown = "shutdown",
    UnlockSource = "unlock-source"
}

export enum DaemonResponseStatus {
    Error = "error",
    OK = "ok"
}

/** Why a command failed; the cli turns these into exit codes (C-058) */
export enum ErrorCode {
    Ambiguous = "ambiguous",
    Error = "error",
    Exists = "exists",
    Locked = "locked",
    NotFound = "not_found",
    Usage = "usage"
}

export enum DatasourceType {
    File = "file"
}

export interface AddVaultPayload {
    initialise?: boolean;
    masterPassword: string;
    name: string;
    path?: string | null;
    type: DatasourceType;
}

export interface AddVaultResponse {
    sourceID: string;
}

export interface ListSourcesPayload {
    locked: boolean;
    unlocked: boolean;
}

export interface ListSourcesResponse {
    sources: Array<VaultDescription>;
}

export interface ListTreePayload {
    id: UUID;
    /** Group titles from the vault root down; empty for the root */
    path?: Array<string>;
}

/** An entry as list shows it: never a password, note, OTP or custom field */
export interface EntrySummary {
    id: UUID;
    title: string;
    type: string;
    username: string | null;
    url: string | null;
}

export interface GroupTree {
    id: UUID;
    title: string;
    groups: Array<GroupTree>;
    entries: Array<EntrySummary>;
}

export interface ListTreeResponse {
    vault: { id: UUID; name: string };
    /** The group the path named, or null for the vault root */
    group: { id: UUID; title: string } | null;
    groups: Array<GroupTree>;
    entries: Array<EntrySummary>;
}

export interface LockSourcesPayload {
    all?: boolean;
    id?: UUID;
}

export interface LockSourcesResponse {
    lockedIDs: Array<UUID>;
}

export interface RemoveSourcesPayload {
    all?: boolean;
    id?: VaultSourceID;
}

export interface RemoveSourcesResponse {
    removedIDs: Array<UUID>;
}

export interface UnlockSourcePayload {
    id?: UUID;
    masterPassword?: string;
}

export interface UnlockSourceResponse {
    vault: VaultDescription;
}

export interface DaemonRequest {
    type: DaemonCommand;
    payload?: AddVaultPayload | ListSourcesPayload | ListTreePayload | LockSourcesPayload | RemoveSourcesPayload | UnlockSourcePayload;
}

export interface DaemonResponse {
    status: DaemonResponseStatus;
    error?: string;
    code?: ErrorCode;
    payload?: AddVaultResponse | ListSourcesResponse | ListTreeResponse | LockSourcesResponse | RemoveSourcesResponse | UnlockSourceResponse;
}

export interface VaultDescription {
    id: VaultSourceID;
    index: number;
    name: string;
    order: number;
    status: VaultSourceStatus;
    type: DatasourceType;
}
