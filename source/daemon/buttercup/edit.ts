// Changing entries and groups (step 3c, C-058). Every change is saved to the vault's
// datasource before the reply, and no reply carries a value. Two of core's behaviours
// are guarded here: Entry.delete on an entry already in Trash deletes it for good, and
// Entry.moveToGroup does not check that the group is in the same vault.
import { Entry, Group, VaultSource } from "buttercup";
import { DaemonError, getUnlockedSource, getVaultManager, walkGroups } from "./vaultMgmt.js";
import { Found, NOT_VARIABLES, STANDARD_FIELDS, VARIABLE_NAME, builtInFields, findEntry, foundIn, isText } from "./entries.js";
import {
    EntryChangeResponse,
    EntryCreatePayload,
    EnvImportPayload,
    EnvImportResponse,
    EntryDeletePayload,
    EntryEditPayload,
    EntryMovePayload,
    EntrySetPayload,
    EntryUnsetPayload,
    ErrorCode,
    GroupChangeResponse,
    GroupCreatePayload,
    GroupDeletePayload,
    GroupMovePayload,
    GroupRef,
    GroupRenamePayload,
    GroupTarget
} from "../../types.js";

const usage = (message: string) => new DaemonError(ErrorCode.Usage, message);

function validTitle(title: unknown, what: string): string {
    if (!isText(title) || title.trim() === "" || title.includes("/")) {
        throw usage(`${what} must not be empty or contain '/'`);
    }
    return title;
}

function validPath(path: unknown, min: number): Array<string> {
    if (!Array.isArray(path) || path.length < min || !path.every(isText)) {
        throw usage("path must be a list of titles");
    }
    return path;
}

/** Group titles from the vault root down to this group; stops if a vault holds a loop */
function groupTitles(group: Group | null): Array<string> {
    const titles: Array<string> = [];
    const seen = new Set<string>();
    for (let current = group; current && !seen.has(current.id); current = current.getParentGroup()) {
        seen.add(current.id);
        titles.unshift(current.getTitle());
    }
    return titles;
}

const entryTitle = (entry: Entry) => entry.getProperty("title") ?? "";

function entryChange(found: Found, deleted?: EntryChangeResponse["deleted"]): EntryChangeResponse {
    const path = [found.source.name, ...groupTitles(found.entry.getGroup()), entryTitle(found.entry)].join("/");
    return { ...foundIn(found), path, ...(deleted ? { deleted } : {}) };
}

function groupChange(source: VaultSource, group: Group, deleted?: GroupChangeResponse["deleted"]): GroupChangeResponse {
    return {
        vault: { id: source.id, name: source.name },
        group: { id: group.id, title: group.getTitle() },
        path: [source.name, ...groupTitles(group)].join("/"),
        ...(deleted ? { deleted } : {})
    };
}

const inTrash = (group: Group | null) => !!group && (group.isTrash() || group.isInTrash());

const entryTitleTaken = (group: Group, title: string, except?: string) =>
    group.getEntries().some(entry => entry.id !== except && entryTitle(entry) === title);

const groupTitleTaken = (source: VaultSource, parent: Group | null, title: string, except?: string) =>
    (parent ? parent.getGroups() : source.vault!.getGroups()).some(group => group.id !== except && group.getTitle() === title);

async function findTarget(target: GroupTarget | undefined): Promise<{ source: VaultSource; group: Group | null }> {
    if (!target || typeof target !== "object") throw usage("No target given");
    const path = validPath(target.path, 0);
    const source = await getUnlockedSource(target.id);
    return { source, group: walkGroups(source, path) };
}

async function findGroup(ref: GroupRef): Promise<{ source: VaultSource; group: Group }> {
    const { id, path, groupID } = ref;
    if (groupID !== undefined) {
        if (!isText(groupID)) throw usage("groupID must be a string");
        const sources = id !== undefined ? [await getUnlockedSource(id)] : (await getVaultManager()).unlockedSources;
        for (const source of sources) {
            const group = source.vault!.findGroupByID(groupID);
            if (group) return { source, group };
        }
        throw new DaemonError(ErrorCode.NotFound, `No group with id ${groupID} in the unlocked vaults`);
    }
    const titles = validPath(path, 1);
    const source = await getUnlockedSource(id);
    return { source, group: walkGroups(source, titles) as Group };
}

/** The property a field name means: the one the entry has, else the first spelling */
function propertyFor(entry: Entry, field: string): string {
    const names = STANDARD_FIELDS[field] ?? [field];
    return names.find(name => entry.getProperty(name) !== undefined) ?? names[0];
}

function refuseTitleField(field: unknown): string {
    if (!isText(field)) throw usage("No field given");
    if (field.toLowerCase() === "title") throw usage("Change the title with bcup entry edit --title");
    return field;
}

export async function entryCreate({ id, path, properties }: EntryCreatePayload): Promise<EntryChangeResponse> {
    const titles = validPath(path, 2);
    const title = validTitle(titles[titles.length - 1], "An entry title");
    if (!properties || typeof properties !== "object") throw usage("properties must be an object");
    for (const [key, value] of Object.entries(properties)) {
        if (!["password", "username", "url"].includes(key) || typeof value !== "string") {
            throw usage(`Cannot set ${key} when adding an entry`);
        }
    }
    const source = await getUnlockedSource(id);
    const group = walkGroups(source, titles.slice(0, -1)) as Group;
    if (inTrash(group)) throw usage("Entries cannot be created inside Trash");
    if (entryTitleTaken(group, title)) {
        throw new DaemonError(ErrorCode.Exists, `${[source.name, ...titles].join("/")} already exists`);
    }
    const entry = group.createEntry(title);
    for (const [key, value] of Object.entries(properties)) entry.setProperty(STANDARD_FIELDS[key][0], value);
    await source.save();
    return entryChange({ source, entry });
}

export async function entryEdit(payload: EntryEditPayload): Promise<EntryChangeResponse> {
    const { title, username, url } = payload;
    if (title === undefined && username === undefined && url === undefined) throw usage("Nothing to change");
    for (const value of [username, url]) {
        if (value !== undefined && typeof value !== "string") throw usage("username and url must be strings");
    }
    const found = await findEntry(payload);
    const { source, entry } = found;
    if (title !== undefined) {
        validTitle(title, "An entry title");
        if (entryTitleTaken(entry.getGroup(), title, entry.id)) {
            throw new DaemonError(ErrorCode.Exists, `${title} already exists in ${groupTitles(entry.getGroup()).join("/")}`);
        }
        entry.setProperty("title", title);
    }
    if (username !== undefined) entry.setProperty(propertyFor(entry, "username"), username);
    if (url !== undefined) entry.setProperty(propertyFor(entry, "url"), url);
    await source.save();
    return entryChange(found);
}

export async function entrySet(payload: EntrySetPayload): Promise<EntryChangeResponse> {
    const field = refuseTitleField(payload.field);
    if (typeof payload.value !== "string") throw usage("value must be a string");
    const found = await findEntry(payload);
    found.entry.setProperty(propertyFor(found.entry, field), payload.value);
    await found.source.save();
    return entryChange(found);
}

export async function entryUnset(payload: EntryUnsetPayload): Promise<EntryChangeResponse> {
    const field = refuseTitleField(payload.field);
    const found = await findEntry(payload);
    const property = (STANDARD_FIELDS[field] ?? [field]).find(name => found.entry.getProperty(name) !== undefined);
    if (!property) throw new DaemonError(ErrorCode.NotFound, `${entryTitle(found.entry)} has no field ${field}`);
    found.entry.deleteProperty(property);
    await found.source.save();
    return entryChange(found);
}

export async function entryMove(payload: EntryMovePayload): Promise<EntryChangeResponse> {
    const found = await findEntry(payload);
    const target = await findTarget(payload.target);
    if (target.source.id !== found.source.id) throw usage("Entries can only move within the same vault");
    if (!target.group) throw usage("Entries live in groups: name one");
    if (inTrash(target.group)) throw usage("To move an entry to Trash, use bcup entry delete");
    if (target.group.id !== found.entry.getGroup().id) {
        if (entryTitleTaken(target.group, entryTitle(found.entry))) {
            throw new DaemonError(ErrorCode.Exists, `${entryTitle(found.entry)} already exists in ${groupTitles(target.group).join("/")}`);
        }
        found.entry.moveToGroup(target.group);
        await found.source.save();
    }
    return entryChange(found);
}

export async function entryDelete(payload: EntryDeletePayload): Promise<EntryChangeResponse> {
    const permanent = payload.permanent === true;
    const found = await findEntry(payload);
    if (found.entry.isInTrash() && !permanent) {
        throw usage(`${entryTitle(found.entry)} is already in Trash: delete it for good with --permanent`);
    }
    const before = entryChange(found);
    found.entry.delete(permanent);
    await found.source.save();
    if (permanent) return { ...before, deleted: "permanent" };
    return entryChange(found, "trash");
}

/**
 * bcup env import (B-774, C-092): variables into an entry's custom fields. Everything is
 * checked before the vault changes, then saved once; a refusal changes nothing.
 */
export async function envImport(payload: EnvImportPayload): Promise<EnvImportResponse> {
    const { variables, create = false, replace = false } = payload;
    if (!variables || typeof variables !== "object" || Array.isArray(variables)) throw usage("variables must be an object");
    const names = Object.keys(variables);
    if (names.length === 0) throw usage("No variables to import");
    for (const name of names) {
        if (!VARIABLE_NAME.test(name)) throw usage(`${name} is not a variable name`);
        if (typeof variables[name] !== "string") throw usage("Every value must be a string");
        if (NOT_VARIABLES.has(name)) throw usage(`${name} is a built-in field, not a variable`);
        if (variables[name].startsWith("bcup://")) throw usage(`${name} is a bcup:// reference: keep references in an env file for bcup run`);
    }
    let found: Found;
    if (create) {
        if (payload.entryID !== undefined) throw usage("A new entry is named by its path, not an id");
        const titles = validPath(payload.path, 2);
        const title = validTitle(titles[titles.length - 1], "An entry title");
        const source = await getUnlockedSource(payload.id);
        const group = walkGroups(source, titles.slice(0, -1)) as Group;
        if (inTrash(group)) throw usage("Entries cannot be created inside Trash");
        if (entryTitleTaken(group, title)) {
            throw new DaemonError(ErrorCode.Exists, `${[source.name, ...titles].join("/")} already exists: leave out --create to add to it`);
        }
        // Nothing below can refuse: a new login's built-in fields are all in NOT_VARIABLES
        found = { source, entry: group.createEntry(title) };
    } else {
        found = await findEntry(payload);
        const builtIn = builtInFields(found.entry);
        const taken = names.filter(name => builtIn.has(name));
        if (taken.length > 0) throw usage(`${taken.join(", ")}: built-in fields of ${entryTitle(found.entry)}, not variables`);
    }
    const added: Array<string> = [];
    const replaced: Array<string> = [];
    const unchanged: Array<string> = [];
    for (const name of names) {
        const current = found.entry.getProperty(name);
        if (current === undefined) added.push(name);
        else if (current === variables[name]) unchanged.push(name);
        else replaced.push(name);
    }
    if (replaced.length > 0 && !replace) {
        throw new DaemonError(
            ErrorCode.Exists,
            `${entryTitle(found.entry)} already has ${replaced.join(", ")} with another value: --replace replaces them`
        );
    }
    if (added.length + replaced.length > 0) {
        for (const name of [...added, ...replaced]) found.entry.setProperty(name, variables[name]);
        await found.source.save();
    }
    return { ...entryChange(found), added, replaced, unchanged };
}

export async function groupCreate({ id, path }: GroupCreatePayload): Promise<GroupChangeResponse> {
    const titles = validPath(path, 1);
    const title = validTitle(titles[titles.length - 1], "A group title");
    const source = await getUnlockedSource(id);
    const parent = walkGroups(source, titles.slice(0, -1));
    if (inTrash(parent)) throw usage("Groups cannot be created inside Trash");
    if (groupTitleTaken(source, parent, title)) {
        throw new DaemonError(ErrorCode.Exists, `${[source.name, ...titles].join("/")} already exists`);
    }
    const group = parent ? parent.createGroup(title) : source.vault!.createGroup(title);
    await source.save();
    return groupChange(source, group);
}

export async function groupRename(payload: GroupRenamePayload): Promise<GroupChangeResponse> {
    const { source, group } = await findGroup(payload);
    if (group.isTrash()) throw usage("Trash cannot be renamed");
    const title = validTitle(payload.title, "A group title");
    if (groupTitleTaken(source, group.getParentGroup(), title, group.id)) {
        throw new DaemonError(ErrorCode.Exists, `A group named ${title} already exists there`);
    }
    group.setTitle(title);
    await source.save();
    return groupChange(source, group);
}

export async function groupMove(payload: GroupMovePayload): Promise<GroupChangeResponse> {
    const { source, group } = await findGroup(payload);
    if (group.isTrash()) throw usage("Trash cannot be moved");
    const target = await findTarget(payload.target);
    if (target.source.id !== source.id) throw usage("Groups can only move within the same vault");
    if (inTrash(target.group)) throw usage("To move a group to Trash, use bcup group delete");
    if (groupTitleTaken(source, target.group, group.getTitle(), group.id)) {
        throw new DaemonError(ErrorCode.Exists, `A group named ${group.getTitle()} already exists there`);
    }
    // Checked here, not left to core: the core commit the cli locks (f46a5c3) lacks the
    // self-move guard (B-692), and a group moved into itself becomes a loop
    if (target.group && (target.group.id === group.id || group.findGroupByID(target.group.id))) {
        throw new DaemonError(ErrorCode.Error, "A group cannot move into itself or a group below it");
    }
    group.moveTo(target.group ?? source.vault!);
    await source.save();
    return groupChange(source, group);
}

export async function groupDelete(payload: GroupDeletePayload): Promise<GroupChangeResponse> {
    const permanent = payload.permanent === true;
    const { source, group } = await findGroup(payload);
    if (group.isTrash()) throw usage("Trash cannot be deleted");
    if (group.isInTrash() && !permanent) {
        throw usage(`${group.getTitle()} is already in Trash: delete it for good with --permanent`);
    }
    const before = groupChange(source, group);
    group.delete(permanent);
    await source.save();
    if (permanent) return { ...before, deleted: "permanent" };
    return groupChange(source, group, "trash");
}
