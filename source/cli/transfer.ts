// export and import (step 3d, C-058). An export is never printed: it goes into a new
// file, mode 0600, created without following a symlink. --force replaces a regular file
// or a link by renaming a new file over it, so nothing is written through a link or
// into a device.
import { randomBytes } from "node:crypto";
import { lstat, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { call, listVaults } from "./daemon.js";
import { CliError, usageError } from "./errors.js";
import { Context, Values, output, pickVault } from "./commands.js";
import { DaemonCommand, ErrorCode, ExportVaultResponse, IMPORT_FORMATS, ImportFileResponse, ImportFormat } from "../types.js";

const text = (values: Values, name: string): string | undefined => (typeof values[name] === "string" ? (values[name] as string) : undefined);

function today(): string {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** What is at the path now, without following a link; null when nothing */
async function whatIsAt(file: string) {
    try {
        return await lstat(file);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
    }
}

async function checkTarget(file: string, force: boolean): Promise<boolean> {
    const existing = await whatIsAt(file);
    if (!existing) return false;
    if (!force) throw new CliError(ErrorCode.Exists, `${file} already exists: --force replaces it`);
    if (!existing.isFile() && !existing.isSymbolicLink()) throw usageError("An export goes only into a regular file");
    return true;
}

/** Create a new file (O_EXCL: fails on anything already there, a link included), mode 0600 */
async function writeNew(file: string, content: string) {
    const handle = await open(file, "wx", 0o600);
    try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
    } finally {
        await handle.close();
    }
}

async function writeExport(file: string, content: string, replace: boolean) {
    if (!replace) {
        try {
            await writeNew(file, content);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EEXIST") {
                throw new CliError(ErrorCode.Exists, `${file} already exists: --force replaces it`);
            }
            throw err;
        }
        return;
    }
    const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
    try {
        await writeNew(temporary, content);
        // rename replaces the link itself, never what it points at
        await rename(temporary, file);
    } catch (err) {
        await rm(temporary, { force: true });
        throw err;
    }
}

export async function exportCommand(ctx: Context, [name]: Array<string>, values: Values) {
    const target = text(values, "output");
    if (target === undefined || target === "-" || target.trim() === "") {
        throw usageError("Name the file with --output <file>: an export is never printed");
    }
    const file = path.resolve(process.cwd(), target);
    const force = values.force === true;
    const vault = pickVault(await listVaults(), name, "export");
    // Before any secret leaves the daemon
    const replace = await checkTarget(file, force);
    const result = await call<ExportVaultResponse>(DaemonCommand.ExportVault, { id: vault.id });
    console.error(`Warning: ${file} holds every password of ${result.vault.name} in plain text. Keep it safe and delete it when done.`);
    await writeExport(file, result.csv, replace);
    output(ctx, { vault: result.vault, output: file }, () => console.log(`Exported ${result.vault.name} to ${file}`));
}

export async function importCommand(ctx: Context, [name]: Array<string>, values: Values) {
    const input = text(values, "input");
    if (input === undefined || input.trim() === "") throw usageError("Name the file with --input <file>");
    const format = text(values, "format");
    if (format === undefined || !IMPORT_FORMATS.includes(format as ImportFormat)) {
        throw usageError(`--format is one of: ${IMPORT_FORMATS.join(", ")}`);
    }
    const group = text(values, "group") ?? `Import (${format}, ${today()})`;
    if (group.trim() === "" || group.includes("/")) throw usageError("A group title must not be empty or contain '/'");
    const vault = pickVault(await listVaults(), name, "import");
    const result = await call<ImportFileResponse>(DaemonCommand.ImportFile, {
        id: vault.id,
        path: path.resolve(process.cwd(), input),
        format: format as ImportFormat,
        group
    });
    output(ctx, result, () =>
        console.log(`Imported ${result.imported.entries} entries in ${result.imported.groups} groups into ${result.path}`)
    );
}
