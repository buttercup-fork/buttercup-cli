// Files that hold secrets in plain text (export, step 3d, C-058; inject, B-773, C-091).
// Always a new file, mode 0600, created without following a symlink. --force replaces a
// regular file or a link by renaming a new file over it, so nothing is written through a
// link or into a device.
import { randomBytes } from "node:crypto";
import { lstat, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { CliError, usageError } from "../cli/errors.js";
import { ErrorCode } from "../types.js";

/** What is at the path now, without following a link; null when nothing */
async function whatIsAt(file: string) {
    try {
        return await lstat(file);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
    }
}

/**
 * Before any secret leaves the daemon: true when --force will replace what is there.
 * what: "An export" / "An inject output", for the message.
 */
export async function checkTarget(file: string, force: boolean, what: string): Promise<boolean> {
    const existing = await whatIsAt(file);
    if (!existing) return false;
    if (!force) throw new CliError(ErrorCode.Exists, `${file} already exists: --force replaces it`);
    if (!existing.isFile() && !existing.isSymbolicLink()) throw usageError(`${what} goes only into a regular file`);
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

export async function writeSecretFile(file: string, content: string, replace: boolean) {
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
