// Export and import (step 3d, C-058). Export hands Buttercup CSV to the cli, which
// writes the file. Import reads the file here through the importer fork and copies what
// it holds into a new root group, so nothing mixes with the vault's own groups.
import { stat } from "node:fs/promises";
import path from "node:path";
import { Entry, Group } from "buttercup";
import * as importers from "@buttercup/importer";
import { exportVaultToCSV } from "@buttercup/exporter";
import { DaemonError, getUnlockedSource } from "./vaultMgmt.js";
import {
    ErrorCode,
    ExportVaultPayload,
    ExportVaultResponse,
    IMPORT_FORMATS,
    ImportFilePayload,
    ImportFileResponse,
    ImportFormat
} from "../../types.js";

/** Larger files are refused before parsing: the importers read whole files, and a .1pux is unzipped with no limit (B-677) */
export const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

const IMPORTERS: Record<ImportFormat, importers.ImporterClass> = {
    bitwarden: importers.BitwardenImporter,
    "buttercup-csv": importers.ButtercupCSVImporter,
    csv: importers.CSVImporter,
    "keepass-xml": importers.KeePass2XMLImporter,
    "keepassxc-csv": importers.KeePassXCCSVImporter,
    keeper: importers.KeeperSecurityImporter,
    lastpass: importers.LastPassImporter,
    "1password-1pif": importers.OnePasswordImporter,
    "1password-1pux": importers.OnePassword1PUXImporter
};

/** Attributes that hold the id of another entry: "<entry id>" or "<entry id>:<rest>" */
const LINK_ATTRIBUTE = (name: string) =>
    name === Entry.Attributes.LoginEntry || name.startsWith(Entry.Attributes.PropertyLinkPrefix);

export async function exportVault({ id }: ExportVaultPayload): Promise<ExportVaultResponse> {
    const source = await getUnlockedSource(id);
    return { vault: { id: source.id, name: source.name }, csv: await exportVaultToCSV(source.vault!) };
}

interface Copied {
    groups: number;
    entries: number;
    /** Imported entry id to new entry id */
    ids: Map<string, string>;
    /** New entries with their link attributes as imported */
    links: Array<{ entry: Entry; attributes: Array<[string, string]> }>;
}

function copyGroup(from: Group, into: Group, copied: Copied) {
    if (from.isTrash()) return;
    const group = into.createGroup(from.getTitle());
    copied.groups += 1;
    for (const entry of from.getEntries()) {
        const created = group.createEntry(entry.getProperty("title") ?? "");
        for (const [name, value] of Object.entries(entry.getProperties())) created.setProperty(name, value);
        const links: Array<[string, string]> = [];
        for (const [name, value] of Object.entries(entry.getAttribute())) {
            // Attachment references point at data the import does not carry
            if (name.startsWith(Entry.Attributes.AttachmentPrefix)) continue;
            if (LINK_ATTRIBUTE(name)) links.push([name, value]);
            else created.setAttribute(name, value);
        }
        copied.ids.set(entry.id, created.id);
        if (links.length > 0) copied.links.push({ entry: created, attributes: links });
        copied.entries += 1;
    }
    for (const child of from.getGroups()) copyGroup(child, group, copied);
}

/** Links only to entries in the same file, moved to their new ids; any other is dropped (B-681) */
function remapLinks(copied: Copied) {
    for (const { entry, attributes } of copied.links) {
        for (const [name, value] of attributes) {
            const separator = value.indexOf(":");
            const target = copied.ids.get(separator >= 0 ? value.slice(0, separator) : value);
            if (target) entry.setAttribute(name, separator >= 0 ? `${target}${value.slice(separator)}` : target);
        }
    }
}

export async function importFile(payload: ImportFilePayload): Promise<ImportFileResponse> {
    const { id, format, group: title } = payload;
    const filename = payload.path;
    if (!IMPORT_FORMATS.includes(format)) throw new DaemonError(ErrorCode.Usage, `Unknown format: ${format}`);
    if (typeof filename !== "string" || !path.isAbsolute(filename)) {
        throw new DaemonError(ErrorCode.Usage, "The import path must be absolute");
    }
    if (typeof title !== "string" || title.trim() === "" || title.includes("/")) {
        throw new DaemonError(ErrorCode.Usage, "A group title must not be empty or contain '/'");
    }
    const source = await getUnlockedSource(id);
    const vault = source.vault!;
    if (vault.getGroups().some(group => group.getTitle() === title)) {
        throw new DaemonError(ErrorCode.Exists, `A group named ${title} already exists: choose another with --group`);
    }
    const name = path.basename(filename);
    let size: number;
    try {
        const info = await stat(filename);
        if (!info.isFile()) throw new DaemonError(ErrorCode.Usage, `${name} is not a file`);
        size = info.size;
    } catch (err) {
        if (err instanceof DaemonError) throw err;
        if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new DaemonError(ErrorCode.NotFound, `No file at ${filename}`);
        throw new DaemonError(ErrorCode.Error, `Could not read ${name}`);
    }
    if (size > MAX_IMPORT_BYTES) throw new DaemonError(ErrorCode.Error, `${name} is too large to import (over 50 MiB)`);
    let incoming;
    try {
        incoming = await (await IMPORTERS[format].loadFromFile(filename)).export();
    } catch {
        // The importers' messages can quote the file's contents (B-675): never pass them on
        throw new DaemonError(ErrorCode.Error, `Could not read ${name} as ${format}`);
    }
    const root = vault.createGroup(title);
    const copied: Copied = { groups: 0, entries: 0, ids: new Map(), links: [] };
    for (const group of incoming.getGroups()) copyGroup(group, root, copied);
    remapLinks(copied);
    await source.save();
    return {
        vault: { id: source.id, name: source.name },
        group: { id: root.id, title },
        path: `${source.name}/${title}`,
        imported: { groups: copied.groups, entries: copied.entries }
    };
}
