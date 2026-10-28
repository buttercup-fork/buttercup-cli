import { accessSync, constants, existsSync, statSync } from "node:fs";
import path from "node:path";

/** An executable in an absolute PATH folder (an empty or relative entry would mean the working folder) */
export function which(name: string): string | null {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
        if (!path.isAbsolute(dir)) continue;
        const file = path.join(dir, name);
        try {
            accessSync(file, constants.X_OK);
            if (statSync(file).isFile()) return file;
        } catch {
            // not here
        }
    }
    return null;
}

/**
 * A program in Windows' System32 by absolute path: Windows also looks for a bare name
 * in the working folder
 */
export function system32(...parts: Array<string>): string | null {
    const file = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);
    return existsSync(file) ? file : null;
}
