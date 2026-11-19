import { VaultSourceID, VaultSourceStatus } from "buttercup";

export type UUID = string;

export enum DaemonCommand {
    AddVault = "add-vault",
    EntryCreate = "entry-create",
    EntryDelete = "entry-delete",
    EntryEdit = "entry-edit",
    EntryMove = "entry-move",
    EntrySet = "entry-set",
    EntryUnset = "entry-unset",
    EnvImport = "env-import",
    ExportVault = "export-vault",
    ImportFile = "import-file",
    GroupCreate = "group-create",
    GroupDelete = "group-delete",
    GroupMove = "group-move",
    GroupRename = "group-rename",
    GetField = "get-field",
    GetOTP = "get-otp",
    ListSources = "list-sources",
    ListTree = "list-tree",
    LockSources = "lock-sources",
    RemoveSources = "remove-sources",
    ResolveEnv = "resolve-env",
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
    File = "file",
    WebDAV = "webdav"
}

export interface AddVaultPayload {
    initialise?: boolean;
    masterPassword: string;
    name: string;
    /** A file vault's absolute path */
    path?: string | null;
    type: DatasourceType;
    /** A WebDAV vault's URL (C-059); the daemon splits it */
    url?: string;
    /** WebDAV sign-in; both or neither */
    username?: string;
    password?: string;
    /** Plain http to another computer, accepted with --allow-http */
    allowInsecure?: boolean;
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

/** Never variables: the standard fields have their own names in references (bcup://.../password) */
export const NOT_VARIABLE_NAMES: ReadonlyArray<string> = ["title", "username", "password", "URL", "url", "notes"];

/** A reference to resolve: optional (presets, B-795) answers present: false instead of an error */
export interface ResolveRef extends GetFieldPayload {
    optional?: boolean;
}

/** bcup run (B-772, C-090): every value in one request, or an error and none */
export interface ResolveEnvPayload {
    /** --env: each entry's custom fields become variables */
    entries?: Array<EntryRef>;
    /** bcup:// references and preset fields, answered in the same order */
    refs?: Array<ResolveRef>;
    /**
     * No values at all: the entries' variable names (bcup env show without --reveal,
     * B-774) and, for references, whether each field is there (bcup setup, B-795 F5)
     */
    namesOnly?: boolean;
}

export interface ResolvedRef extends EntryFoundIn {
    field: string;
    present: boolean;
    /** Only when present and not namesOnly */
    value?: string;
}

export interface ResolveEnvResponse {
    /** variables is empty with namesOnly */
    entries: Array<EntryFoundIn & { names: Array<string>; variables: Record<string, string> }>;
    refs: Array<ResolvedRef>;
}

/** bcup env import (B-774, C-092): variables into an entry's custom fields, one save */
export interface EnvImportPayload extends EntryRef {
    variables: Record<string, string>;
    /** Make the entry (by path) when it does not exist yet */
    create?: boolean;
    /** Replace variables the entry has with another value */
    replace?: boolean;
}

/** Names only, never a value */
export interface EnvImportResponse extends EntryChangeResponse {
    added: Array<string>;
    replaced: Array<string>;
    unchanged: Array<string>;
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

/** One group: by vault id and path of titles, or by group id */
export interface GroupRef {
    id?: UUID;
    path?: Array<string>;
    groupID?: UUID;
}

/** Where to move to: a vault and the group titles below it (empty for the vault root) */
export interface GroupTarget {
    id: UUID;
    path: Array<string>;
}

export type Deleted = "trash" | "permanent";

export interface EntryCreatePayload {
    id: UUID;
    /** Group titles, then the new entry's title */
    path: Array<string>;
    /** password, username, url (the cli's names) */
    properties: Record<string, string>;
}

export interface EntryEditPayload extends EntryRef {
    title?: string;
    username?: string;
    url?: string;
}

export interface EntrySetPayload extends EntryRef {
    field: string;
    value: string;
}

export interface EntryUnsetPayload extends EntryRef {
    field: string;
}

export interface EntryMovePayload extends EntryRef {
    target: GroupTarget;
}

export interface EntryDeletePayload extends EntryRef {
    permanent?: boolean;
}

/** What changed, never a value */
export interface EntryChangeResponse extends EntryFoundIn {
    /** "Vault/Group/.../Title"; for a permanent delete, where it was */
    path: string;
    deleted?: Deleted;
}

export interface GroupCreatePayload {
    id: UUID;
    /** Parent group titles, then the new group's title */
    path: Array<string>;
}

export interface GroupRenamePayload extends GroupRef {
    title: string;
}

export interface GroupMovePayload extends GroupRef {
    target: GroupTarget;
}

export interface GroupDeletePayload extends GroupRef {
    permanent?: boolean;
}

export interface GroupChangeResponse {
    vault: { id: UUID; name: string };
    group: { id: UUID; title: string };
    path: string;
    deleted?: Deleted;
}

/** import --format names (step 3d), one per importer of the importer fork */
export const IMPORT_FORMATS = [
    "bitwarden",
    "buttercup-csv",
    "csv",
    "keepass-xml",
    "keepassxc-csv",
    "keeper",
    "lastpass",
    "1password-1pif",
    "1password-1pux"
] as const;

export type ImportFormat = (typeof IMPORT_FORMATS)[number];

export interface ExportVaultPayload {
    id: UUID;
}

/** Buttercup CSV: every value in plain text. The cli writes it, never prints it */
export interface ExportVaultResponse {
    vault: { id: UUID; name: string };
    csv: string;
}

export interface ImportFilePayload {
    id: UUID;
    /** Absolute */
    path: string;
    format: ImportFormat;
    /** The new root group that takes the import */
    group: string;
}

export interface ImportFileResponse {
    vault: { id: UUID; name: string };
    group: { id: UUID; title: string };
    path: string;
    imported: { groups: number; entries: number };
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
        | EntryCreatePayload
        | EntryDeletePayload
        | EntryEditPayload
        | EntryMovePayload
        | EntrySetPayload
        | EntryUnsetPayload
        | EnvImportPayload
        | ExportVaultPayload
        | ImportFilePayload
        | GroupCreatePayload
        | GroupDeletePayload
        | GroupMovePayload
        | GroupRenamePayload
        | GetFieldPayload
        | GetOTPPayload
        | ListSourcesPayload
        | ListTreePayload
        | LockSourcesPayload
        | RemoveSourcesPayload
        | ResolveEnvPayload
        | SearchPayload
        | UnlockSourcePayload;
    /**
     * false: this request does not count as use, so the idle timer runs on. Credential
     * helpers send it: git, docker and AWS call them in the background, and those calls
     * must not keep the vaults unlocked (B-805 H2)
     */
    renew?: boolean;
}

export interface DaemonResponse {
    status: DaemonResponseStatus;
    error?: string;
    code?: ErrorCode;
    payload?:
        | AddVaultResponse
        | EntryChangeResponse
        | EnvImportResponse
        | ExportVaultResponse
        | ImportFileResponse
        | GroupChangeResponse
        | GetFieldResponse
        | GetOTPResponse
        | ListSourcesResponse
        | ListTreeResponse
        | LockSourcesResponse
        | RemoveSourcesResponse
        | ResolveEnvResponse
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
