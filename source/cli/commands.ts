import path from "node:path";
import chalk from "chalk";
import Table from "cli-table3";
import { sendMessage } from "../client/request.js";
import { call, daemonRunning, listVaults } from "./daemon.js";
import { CliError, usageError } from "./errors.js";
import { readPassword } from "./password.js";
import {
    AddVaultResponse,
    DaemonCommand,
    DatasourceType,
    EntrySummary,
    ErrorCode,
    GroupTree,
    ListTreeResponse,
    LockSourcesResponse,
    UnlockSourceResponse,
    VaultDescription
} from "../types.js";

export interface Context {
    json: boolean;
}

export type Values = Record<string, string | boolean | undefined>;

const JSON_VERSION = 1;

function output(ctx: Context, data: object, text: () => void) {
    if (ctx.json) {
        console.log(JSON.stringify({ version: JSON_VERSION, ...data }, undefined, 2));
    } else {
        text();
    }
}

const vaultSummary = (vault: VaultDescription) => ({ id: vault.id, name: vault.name, status: vault.status, type: vault.type });

function colourStatus(status: string): string {
    if (status === "unlocked") return chalk.green(status);
    if (status === "locked") return chalk.red(status);
    return status;
}

/** A vault by name, or the only one when no name is given */
function pickVault(vaults: Array<VaultDescription>, name: string | undefined, command: string): VaultDescription {
    if (name !== undefined) {
        const vault = vaults.find(item => item.name === name);
        if (!vault) throw new CliError(ErrorCode.NotFound, `No vault named ${name}`);
        return vault;
    }
    if (vaults.length === 1) return vaults[0];
    if (vaults.length === 0) {
        throw new CliError(ErrorCode.NotFound, "No vaults yet: add one with bcup vault add <file>");
    }
    const names = vaults.map(vault => vault.name).join(", ");
    throw usageError(`Several vaults (${names}): name one, as in bcup ${command} ${vaults[0].name}`);
}

/**
 * "Vault/Group/Sub": the vault part may be left out when there is one vault.
 * Returns the vault and the group titles below it.
 */
function resolvePath(vaults: Array<VaultDescription>, target: string | undefined, command: string): { vault: VaultDescription; groups: Array<string> } {
    const parts = (target ?? "").split("/").filter(part => part.length > 0);
    if (parts.length > 0) {
        const named = vaults.find(vault => vault.name === parts[0]);
        if (named) return { vault: named, groups: parts.slice(1) };
        if (vaults.length === 1) return { vault: vaults[0], groups: parts };
        throw new CliError(ErrorCode.NotFound, `No vault named ${parts[0]}`);
    }
    return { vault: pickVault(vaults, undefined, command), groups: [] };
}

export async function status(ctx: Context) {
    // Never starts the daemon: status only reports
    const running = await daemonRunning();
    const vaults = running ? (await listVaults()).map(vaultSummary) : null;
    output(ctx, { daemon: { running }, vaults }, () => {
        console.log(`Daemon   ${running ? chalk.green("running") : chalk.red("not running")}`);
        if (!vaults) return;
        console.log(vaults.length === 0 ? "Vaults   none (bcup vault add <file>)" : "Vaults");
        for (const vault of vaults) console.log(`  ${vault.name}  ${colourStatus(vault.status)}`);
    });
}

function printTree(groups: Array<GroupTree>, entries: Array<EntrySummary>, indent: string) {
    for (const entry of entries) {
        const extra = [entry.username, entry.url].filter(Boolean).map(item => chalk.dim(item as string));
        console.log(`${indent}${entry.title}${extra.length ? "  " + extra.join("  ") : ""}`);
    }
    for (const group of groups) {
        console.log(`${indent}${chalk.bold(group.title)}/`);
        printTree(group.groups, group.entries, `${indent}  `);
    }
}

export async function list(ctx: Context, [target]: Array<string>) {
    const { vault, groups } = resolvePath(await listVaults(), target, "list");
    const tree = await call<ListTreeResponse>(DaemonCommand.ListTree, { id: vault.id, path: groups });
    output(ctx, tree, () => {
        console.log(chalk.bold([tree.vault.name, ...groups].join("/")));
        printTree(tree.groups, tree.entries, "  ");
    });
}

export async function unlock(ctx: Context, [name]: Array<string>, values: Values) {
    const vault = pickVault(await listVaults(), name, "unlock");
    const masterPassword = await readPassword({ fromStdin: values["password-stdin"] === true });
    const { vault: unlocked } = await call<UnlockSourceResponse>(DaemonCommand.UnlockSource, { id: vault.id, masterPassword });
    output(ctx, { vault: vaultSummary(unlocked) }, () => console.log(`Unlocked ${unlocked.name}`));
}

export async function lock(ctx: Context, [name]: Array<string>, values: Values) {
    const all = values.all === true;
    if (all && name !== undefined) throw usageError("Name a vault or use --all, not both");
    const vaults = await listVaults();
    const target = all ? null : pickVault(vaults, name, "lock");
    const { lockedIDs } = await call<LockSourcesResponse>(
        DaemonCommand.LockSources,
        target ? { id: target.id } : { all: true }
    );
    const locked = lockedIDs.map(id => ({ id, name: vaults.find(vault => vault.id === id)?.name ?? id }));
    output(ctx, { locked }, () => {
        console.log(locked.length === 0 ? "No vault was unlocked" : `Locked ${locked.map(item => item.name).join(", ")}`);
    });
}

export async function vaultAdd(ctx: Context, [file]: Array<string>, values: Values) {
    const filename = path.resolve(process.cwd(), file);
    const name = typeof values.name === "string" ? values.name : path.basename(filename, path.extname(filename)) || "vault";
    if (name.trim() === "" || name.includes("/")) {
        throw usageError("A vault name must not be empty or contain '/'");
    }
    const create = values.create === true;
    const masterPassword = await readPassword({ fromStdin: values["password-stdin"] === true, confirm: create });
    const { sourceID } = await call<AddVaultResponse>(DaemonCommand.AddVault, {
        initialise: create,
        masterPassword,
        name,
        path: filename,
        type: DatasourceType.File
    });
    const added = (await listVaults()).find(vault => vault.id === sourceID);
    const summary = added ? vaultSummary(added) : { id: sourceID, name, status: "unlocked", type: DatasourceType.File };
    output(ctx, { vault: summary }, () => console.log(`${create ? "Created" : "Added"} ${name} (${filename})`));
}

export async function vaultList(ctx: Context) {
    const vaults = (await listVaults()).map(vaultSummary);
    output(ctx, { vaults }, () => {
        if (vaults.length === 0) {
            console.log("No vaults yet: add one with bcup vault add <file>");
            return;
        }
        const table = new Table({ head: ["Name", "Status", "Type", "ID"].map(head => chalk.bold(head)) });
        for (const vault of vaults) table.push([vault.name, colourStatus(vault.status), vault.type, vault.id]);
        console.log(table.toString());
    });
}

export async function vaultRemove(ctx: Context, [name]: Array<string>) {
    const vault = pickVault(await listVaults(), name, "vault remove");
    await call(DaemonCommand.RemoveSources, { id: vault.id });
    output(ctx, { removed: { id: vault.id, name: vault.name } }, () => console.log(`Removed ${vault.name} (the file stays)`));
}

export async function daemonStop(ctx: Context) {
    const running = await daemonRunning();
    if (running) await sendMessage({ type: DaemonCommand.Shutdown });
    output(ctx, { stopped: running }, () => console.log(running ? "Daemon stopped" : "The daemon is not running"));
}
