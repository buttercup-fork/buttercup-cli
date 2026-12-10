// entry and group commands (step 3c, C-058). Secret values come from stdin, --generate
// or a hidden prompt, never from arguments; what cannot be undone needs --yes or a yes.
import { call, listVaults } from "./daemon.js";
import { usageError } from "./errors.js";
import { Context, Values, entryRef, generateFromOptions, output, resolvePath } from "./commands.js";
import { confirmOrYes, readPassword, readSecretValue } from "./password.js";
import { safeText } from "../library/terminal.js";
import { DaemonCommand, EntryChangeResponse, GroupChangeResponse, GroupRef, GroupTarget } from "../types.js";

const text = (values: Values, name: string): string | undefined => (typeof values[name] === "string" ? (values[name] as string) : undefined);

function checkTitle(title: string) {
    if (title.trim() === "" || title.includes("/")) throw usageError("A title must not be empty or contain '/'");
}

/** With --id the item comes from the option, so one positional fewer: [item positionals, the other argument] */
function splitByID(positionals: Array<string>, values: Values, other: string, command: string, item: string): [Array<string>, string] {
    const byID = text(values, "id") !== undefined;
    if (positionals.length !== (byID ? 1 : 2)) {
        throw usageError(`Usage: bcup ${command} ${byID ? "--id <id>" : `<${item}>`} <${other}>`);
    }
    return byID ? [[], positionals[0]] : [[positionals[0]], positionals[1]];
}

async function groupRef([target]: Array<string>, values: Values, command: string): Promise<GroupRef> {
    const id = text(values, "id");
    if (id !== undefined && target !== undefined) throw usageError("Name the group by path or by --id, not both");
    if (id !== undefined) {
        if (id.trim() === "") throw usageError("--id needs a group id");
        return { groupID: id };
    }
    const { vault, groups } = resolvePath(await listVaults(), target, command);
    if (groups.length === 0) throw usageError(`Name a group: bcup ${command} Vault/Group`);
    return { id: vault.id, path: groups };
}

async function target(destination: string, command: string): Promise<GroupTarget> {
    const { vault, groups } = resolvePath(await listVaults(), destination, command);
    return { id: vault.id, path: groups };
}

function sources(values: Values, stdinFlag: string): { fromStdin: boolean; generate: boolean } {
    const fromStdin = values[stdinFlag] === true;
    const generate = values.generate === true;
    if (fromStdin && generate) throw usageError(`Give only one of --${stdinFlag} and --generate`);
    if (!generate && (values.length !== undefined || values["no-symbols"] !== undefined)) {
        throw usageError("--length and --no-symbols go with --generate");
    }
    return { fromStdin, generate };
}

export async function entryAdd(ctx: Context, [path]: Array<string>, values: Values) {
    const { fromStdin, generate } = sources(values, "password-stdin");
    if (!fromStdin && !generate && !process.stdin.isTTY) {
        throw usageError("No terminal to ask for the password: use --password-stdin or --generate");
    }
    const { vault, groups } = resolvePath(await listVaults(), path, "entry add");
    if (groups.length < 2) throw usageError("An entry path needs a group: bcup entry add Vault/Group/Title");
    const password = generate ? generateFromOptions(values) : await readPassword({ fromStdin, confirm: !fromStdin, label: "Password" });
    const properties: Record<string, string> = { password };
    for (const name of ["username", "url"]) {
        const value = text(values, name);
        if (value !== undefined) properties[name] = value;
    }
    const result = await call<EntryChangeResponse>(DaemonCommand.EntryCreate, { id: vault.id, path: groups, properties });
    output(ctx, result, () => console.log(`Added ${safeText(result.path)}`));
}

export async function entryEdit(ctx: Context, positionals: Array<string>, values: Values) {
    const title = text(values, "title");
    const username = text(values, "username");
    const url = text(values, "url");
    if (title === undefined && username === undefined && url === undefined) {
        throw usageError("Nothing to change: give --title, --username or --url");
    }
    if (title !== undefined) checkTitle(title);
    const ref = await entryRef(positionals, values, "entry edit");
    const result = await call<EntryChangeResponse>(DaemonCommand.EntryEdit, { ...ref, title, username, url });
    output(ctx, result, () => console.log(`Changed ${safeText(result.path)}`));
}

function checkField(field: string) {
    if (field.trim() === "") throw usageError("Name a field");
    if (field.toLowerCase() === "title") throw usageError("Change the title with bcup entry edit --title");
}

export async function entrySet(ctx: Context, positionals: Array<string>, values: Values) {
    const [refPositionals, field] = splitByID(positionals, values, "field", "entry set", "entry");
    checkField(field);
    const { fromStdin, generate } = sources(values, "stdin");
    if (!fromStdin && !generate && !process.stdin.isTTY) {
        throw usageError("No terminal to ask for the value: pipe it in with --stdin, or use --generate");
    }
    const ref = await entryRef(refPositionals, values, "entry set");
    const value = generate ? generateFromOptions(values) : await readSecretValue(fromStdin, field);
    const result = await call<EntryChangeResponse>(DaemonCommand.EntrySet, { ...ref, field, value });
    output(ctx, { ...result, field }, () => console.log(`Set ${field} of ${safeText(result.path)}`));
}

export async function entryUnset(ctx: Context, positionals: Array<string>, values: Values) {
    const [refPositionals, field] = splitByID(positionals, values, "field", "entry unset", "entry");
    checkField(field);
    const ref = await entryRef(refPositionals, values, "entry unset");
    const result = await call<EntryChangeResponse>(DaemonCommand.EntryUnset, { ...ref, field });
    output(ctx, { ...result, field }, () => console.log(`Removed ${field} from ${safeText(result.path)}`));
}

export async function entryMove(ctx: Context, positionals: Array<string>, values: Values) {
    const [refPositionals, destination] = splitByID(positionals, values, "group", "entry move", "entry");
    const ref = await entryRef(refPositionals, values, "entry move");
    const to = await target(destination, "entry move");
    if (ref.id !== undefined && ref.id !== to.id) throw usageError("Entries can only move within the same vault");
    const result = await call<EntryChangeResponse>(DaemonCommand.EntryMove, { ...ref, target: to });
    output(ctx, result, () => console.log(`Moved to ${safeText(result.path)}`));
}

export async function entryDelete(ctx: Context, positionals: Array<string>, values: Values) {
    const permanent = values.permanent === true;
    const ref = await entryRef(positionals, values, "entry delete");
    if (permanent) await confirmOrYes(values.yes === true, `Delete ${positionals[0] ?? text(values, "id")} for good?`);
    const result = await call<EntryChangeResponse>(DaemonCommand.EntryDelete, { ...ref, permanent });
    output(ctx, result, () =>
        console.log(result.deleted === "permanent" ? `Deleted ${safeText(result.path)} for good` : `Moved ${safeText(result.entry.title)} to Trash`)
    );
}

export async function groupAdd(ctx: Context, [path]: Array<string>) {
    const { vault, groups } = resolvePath(await listVaults(), path, "group add");
    if (groups.length === 0) throw usageError("Name the new group: bcup group add Vault/Group");
    const result = await call<GroupChangeResponse>(DaemonCommand.GroupCreate, { id: vault.id, path: groups });
    output(ctx, result, () => console.log(`Added ${safeText(result.path)}`));
}

export async function groupRename(ctx: Context, positionals: Array<string>, values: Values) {
    const [refPositionals, title] = splitByID(positionals, values, "title", "group rename", "group");
    checkTitle(title);
    const ref = await groupRef(refPositionals, values, "group rename");
    const result = await call<GroupChangeResponse>(DaemonCommand.GroupRename, { ...ref, title });
    output(ctx, result, () => console.log(`Renamed to ${safeText(result.path)}`));
}

export async function groupMove(ctx: Context, positionals: Array<string>, values: Values) {
    const [refPositionals, destination] = splitByID(positionals, values, "vault or group", "group move", "group");
    const ref = await groupRef(refPositionals, values, "group move");
    const to = await target(destination, "group move");
    if (ref.id !== undefined && ref.id !== to.id) throw usageError("Groups can only move within the same vault");
    const result = await call<GroupChangeResponse>(DaemonCommand.GroupMove, { ...ref, target: to });
    output(ctx, result, () => console.log(`Moved to ${safeText(result.path)}`));
}

export async function groupDelete(ctx: Context, positionals: Array<string>, values: Values) {
    const permanent = values.permanent === true;
    const ref = await groupRef(positionals, values, "group delete");
    if (permanent) {
        await confirmOrYes(values.yes === true, `Delete ${positionals[0] ?? text(values, "id")} and everything in it for good?`);
    }
    const result = await call<GroupChangeResponse>(DaemonCommand.GroupDelete, { ...ref, permanent });
    output(ctx, result, () =>
        console.log(result.deleted === "permanent" ? `Deleted ${safeText(result.path)} for good` : `Moved ${safeText(result.group.title)} to Trash`)
    );
}
