import { VaultSourceID, VaultSourceStatus } from "buttercup";

export type UUID = string;

export enum DaemonCommand {
    AddVault = "add-vault",
    GetField = "get-field",
    GetOTP = "get-otp",
    ListSources = "list-sources",
    ListTree = "list-tree",
    LockSources = "lock-sources",
    RemoveSources = "remove-sources",
    Search = "search",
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

/**
 * One entry: by vault id and path (group titles, then the entry title), or by entry id
 * (in that vault, or in any unlocked vault when id is left out)
 */
export interface EntryRef {
    id?: UUID;
    path?: Array<string>;
    entryID?: UUID;
}

export interface GetFieldPayload extends EntryRef {
    /** password, username, url, notes, or the exact name of another property */
    field: string;
}

export interface EntryFoundIn {
    vault: { id: UUID; name: string };
    entry: { id: UUID; title: string };
}

/** One field of one entry, and nothing else (C-058) */
export interface GetFieldResponse extends EntryFoundIn {
    field: string;
    value: string;
}

export interface GetOTPPayload extends EntryRef {
    /** The property holding the OTP URI; needed when an entry has several */
    field?: string;
}

/** The current code only: the OTP secret stays in the daemon */
export interface GetOTPResponse extends EntryFoundIn {
    field: string;
    code: string;
    period: number;
    /** Seconds until the code changes */
    remaining: number;
}

export interface SearchPayload {
    terms: Array<string>;
}

export interface SearchResult {
    vault: { id: UUID; name: string };
    /** "Vault/Group/.../Title" */
    path: string;
    entry: EntrySummary;
}

export interface SearchResponse {
    results: Array<SearchResult>;
    /** Locked vaults, which were not searched */
    skipped: Array<{ id: UUID; name: string }>;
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
    payload?:
        | AddVaultPayload
        | GetFieldPayload
        | GetOTPPayload
        | ListSourcesPayload
        | ListTreePayload
        | LockSourcesPayload
        | RemoveSourcesPayload
        | SearchPayload
        | UnlockSourcePayload;
}

export interface DaemonResponse {
    status: DaemonResponseStatus;
    error?: string;
    code?: ErrorCode;
    payload?:
        | AddVaultResponse
        | GetFieldResponse
        | GetOTPResponse
        | ListSourcesResponse
        | ListTreeResponse
        | LockSourcesResponse
        | RemoveSourcesResponse
        | SearchResponse
        | UnlockSourceResponse;
}

export interface VaultDescription {
    id: VaultSourceID;
    index: number;
    name: string;
    order: number;
    status: VaultSourceStatus;
    type: DatasourceType;
}
