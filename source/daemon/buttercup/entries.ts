// Reading entries (step 3b, C-058). Each command sends only what was asked for: one
// field for get, a code (never the OTP secret) for otp, summaries for search.
import { Entry, EntryPropertyType, Group, VaultSource, VaultSourceStatus, createEntryFacade, isOTPURI } from "buttercup";
import { HOTP, URI } from "otpauth";
import { DaemonError, getUnlockedSource, getVaultManager, summariseEntry, walkGroups } from "./vaultMgmt.js";
import {
    EntryFoundIn,
    EntryRef,
    ErrorCode,
    GetFieldPayload,
    GetFieldResponse,
    GetOTPPayload,
    GetOTPResponse,
    NOT_VARIABLE_NAMES,
    ResolveEnvPayload,
    ResolveEnvResponse,
    SearchPayload,
    SearchResponse,
    SearchResult
} from "../../types.js";

/** The cli's names for the standard properties; any other name is a property as it is */
export const STANDARD_FIELDS: Record<string, Array<string>> = {
    password: ["password"],
    username: ["username"],
    url: ["URL", "url"],
    notes: ["notes"]
};

export const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export interface Found {
    source: VaultSource;
    entry: Entry;
}

export function foundIn({ source, entry }: Found): EntryFoundIn {
    return {
        vault: { id: source.id, name: source.name },
        entry: { id: entry.id, title: entry.getProperty("title") ?? "" }
    };
}

export async function findEntry(ref: EntryRef): Promise<Found> {
    const { id, path, entryID } = ref;
    if (entryID !== undefined) {
        if (!isText(entryID)) throw new DaemonError(ErrorCode.Usage, "entryID must be a string");
        const sources = id !== undefined ? [await getUnlockedSource(id)] : (await getVaultManager()).unlockedSources;
        for (const source of sources) {
            const entry = source.vault!.findEntryByID(entryID);
            if (entry) return { source, entry };
        }
        throw new DaemonError(ErrorCode.NotFound, `No entry with id ${entryID} in the unlocked vaults`);
    }
    if (!Array.isArray(path) || path.length < 2 || !path.every(isText)) {
        throw new DaemonError(ErrorCode.Usage, "path must be group titles then the entry title");
    }
    const source = await getUnlockedSource(id);
    const groupTitles = path.slice(0, -1);
    const title = path[path.length - 1];
    const group = walkGroups(source, groupTitles) as Group;
    const matches = group.getEntries().filter(entry => entry.getProperty("title") === title);
    const where = [source.name, ...path].join("/");
    if (matches.length === 0) throw new DaemonError(ErrorCode.NotFound, `No entry ${where}`);
    if (matches.length > 1) {
        throw new DaemonError(
            ErrorCode.Ambiguous,
            `Several entries match ${where}: ${matches.map(match => match.id).join(", ")} (use --id)`
        );
    }
    return { source, entry: matches[0] };
}

/** The property a field name means, and its value when the entry has it */
function readField(entry: Entry, field: string): { property: string; value: string } | null {
    for (const property of STANDARD_FIELDS[field] ?? [field]) {
        const value = entry.getProperty(property);
        if (value !== undefined) return { property, value };
    }
    return null;
}

export async function getField(payload: GetFieldPayload): Promise<GetFieldResponse> {
    if (!isText(payload.field)) throw new DaemonError(ErrorCode.Usage, "No field given");
    const found = await findEntry(payload);
    const read = readField(found.entry, payload.field);
    if (!read) {
        throw new DaemonError(ErrorCode.NotFound, `${found.entry.getProperty("title") ?? "The entry"} has no field ${payload.field}`);
    }
    return { ...foundIn(found), field: payload.field, value: read.value };
}

export async function getOTP(payload: GetOTPPayload): Promise<GetOTPResponse> {
    const found = await findEntry(payload);
    const title = found.entry.getProperty("title") ?? "The entry";
    let field: string;
    let uri: string;
    if (payload.field !== undefined) {
        if (!isText(payload.field)) throw new DaemonError(ErrorCode.Usage, "field must be a string");
        const read = readField(found.entry, payload.field);
        if (!read) throw new DaemonError(ErrorCode.NotFound, `${title} has no field ${payload.field}`);
        // Never echo the value: it may be a secret that is not an OTP URI
        if (!isOTPURI(read.value)) throw new DaemonError(ErrorCode.Error, `${title}: ${payload.field} is not an OTP field`);
        field = read.property;
        uri = read.value;
    } else {
        const fields = Object.entries(found.entry.getProperties()).filter(([, value]) => isOTPURI(value));
        if (fields.length === 0) throw new DaemonError(ErrorCode.NotFound, `${title} has no OTP field`);
        if (fields.length > 1) {
            throw new DaemonError(
                ErrorCode.Ambiguous,
                `${title} has several OTP fields: ${fields.map(([name]) => name).join(", ")} (use --field)`
            );
        }
        [[field, uri]] = fields;
    }
    let otp;
    try {
        otp = URI.parse(uri);
    } catch {
        throw new DaemonError(ErrorCode.Error, `${title}: ${field} holds an OTP URI that cannot be read`);
    }
    if (otp instanceof HOTP) {
        throw new DaemonError(ErrorCode.Error, `${title}: ${field} is HOTP, which is not supported (counting would change the vault)`);
    }
    const now = Date.now();
    return {
        ...foundIn(found),
        field,
        code: otp.generate({ timestamp: now }),
        period: otp.period,
        remaining: Math.ceil(otp.remaining({ timestamp: now }) / 1000)
    };
}

/** A name a program can read as an environment variable on every platform (C-090) */
export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const NOT_VARIABLES = new Set(NOT_VARIABLE_NAMES);

/** The properties that are built-in fields of the entry's type (title, username, ...) */
export function builtInFields(entry: Entry): Set<string> {
    const names = new Set(NOT_VARIABLES);
    for (const field of createEntryFacade(entry).fields) {
        if (field.propertyType === EntryPropertyType.Property && !field.removeable) names.add(field.property);
    }
    return names;
}

/** An entry's custom fields: the properties that are not built-in fields of its type */
function customFields(entry: Entry): Record<string, string> {
    const title = entry.getProperty("title") ?? "The entry";
    const variables: Record<string, string> = {};
    for (const field of createEntryFacade(entry).fields) {
        if (field.propertyType !== EntryPropertyType.Property || !field.removeable) continue;
        if (NOT_VARIABLES.has(field.property)) continue;
        if (!VARIABLE_NAME.test(field.property)) {
            throw new DaemonError(
                ErrorCode.Usage,
                `${title}: the field "${field.property}" is not a variable name (letters, digits and _, not starting with a digit)`
            );
        }
        variables[field.property] = field.value;
    }
    return variables;
}

/** bcup run (B-772, C-090): every value asked for, or an error and none */
export async function resolveEnv(payload: ResolveEnvPayload): Promise<ResolveEnvResponse> {
    const { entries = [], refs = [], namesOnly = false } = payload;
    if (!Array.isArray(entries) || !Array.isArray(refs) || entries.length + refs.length === 0) {
        throw new DaemonError(ErrorCode.Usage, "Give entries or references to resolve");
    }
    for (const ref of [...entries, ...refs]) {
        if (typeof ref !== "object" || ref === null) throw new DaemonError(ErrorCode.Usage, "Each entry and reference must be an object");
    }
    if (!refs.every(ref => isText(ref.field))) throw new DaemonError(ErrorCode.Usage, "Each reference needs a field");
    if (!refs.every(ref => ref.optional === undefined || typeof ref.optional === "boolean")) {
        throw new DaemonError(ErrorCode.Usage, "optional must be true or false");
    }
    const response: ResolveEnvResponse = { entries: [], refs: [] };
    for (const ref of entries) {
        const found = await findEntry(ref);
        const variables = customFields(found.entry);
        response.entries.push({ ...foundIn(found), names: Object.keys(variables), variables: namesOnly ? {} : variables });
    }
    for (const ref of refs) {
        const found = await findEntry(ref);
        const read = readField(found.entry, ref.field);
        if (!read) {
            if (ref.optional === true) {
                response.refs.push({ ...foundIn(found), field: ref.field, present: false });
                continue;
            }
            throw new DaemonError(ErrorCode.NotFound, `${found.entry.getProperty("title") ?? "The entry"} has no field ${ref.field}`);
        }
        // namesOnly (bcup setup, B-795 F5): whether the field is there, never its value
        response.refs.push({ ...foundIn(found), field: ref.field, present: true, ...(namesOnly ? {} : { value: read.value }) });
    }
    return response;
}

/** Title, username and URL only; every term must appear; Trash is left out */
export async function search({ terms }: SearchPayload): Promise<SearchResponse> {
    if (!Array.isArray(terms) || terms.length === 0 || !terms.every(isText)) {
        throw new DaemonError(ErrorCode.Usage, "Give at least one search term");
    }
    const needles = terms.map(term => term.toLowerCase());
    const manager = await getVaultManager();
    const results: Array<SearchResult> = [];
    const skipped: SearchResponse["skipped"] = [];
    for (const source of manager.sources) {
        if (source.status !== VaultSourceStatus.Unlocked || !source.vault) {
            skipped.push({ id: source.id, name: source.name });
            continue;
        }
        const trashID = source.vault.getTrashGroup()?.id;
        const visit = (group: Group, titles: Array<string>) => {
            if (group.id === trashID) return;
            const here = [...titles, group.getTitle()];
            for (const entry of group.getEntries()) {
                const summary = summariseEntry(entry);
                const haystack = [summary.title, summary.username, summary.url].filter(isText).join("\n").toLowerCase();
                if (needles.every(needle => haystack.includes(needle))) {
                    results.push({ vault: { id: source.id, name: source.name }, path: [source.name, ...here, summary.title].join("/"), entry: summary });
                }
            }
            for (const child of group.getGroups()) visit(child, here);
        };
        for (const group of source.vault.getGroups()) visit(group, []);
    }
    return { results, skipped };
}
