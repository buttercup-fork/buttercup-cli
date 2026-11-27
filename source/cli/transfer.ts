// export and import (step 3d, C-058). An export is never printed: it goes into a new
// file that only the user can read (library/secretFile.ts, shared with inject).
import path from "node:path";
import { call, listVaults } from "./daemon.js";
import { usageError } from "./errors.js";
import { Context, Values, output, pickVault } from "./commands.js";
import { checkTarget, writeSecretFile } from "../library/secretFile.js";
import { safeText } from "../library/terminal.js";
import { DaemonCommand, ExportVaultResponse, IMPORT_FORMATS, ImportFileResponse, ImportFormat } from "../types.js";

const text = (values: Values, name: string): string | undefined => (typeof values[name] === "string" ? (values[name] as string) : undefined);

function today(): string {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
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
    const replace = await checkTarget(file, force, "An export");
    const result = await call<ExportVaultResponse>(DaemonCommand.ExportVault, { id: vault.id });
    console.error(`Warning: ${file} holds every password of ${safeText(result.vault.name)} in plain text. Keep it safe and delete it when done.`);
    await writeSecretFile(file, result.csv, replace);
    output(ctx, { vault: result.vault, output: file }, () => console.log(`Exported ${safeText(result.vault.name)} to ${file}`));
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
        console.log(`Imported ${result.imported.entries} entries in ${result.imported.groups} groups into ${safeText(result.path)}`)
    );
}
