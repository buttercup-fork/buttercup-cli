// bcup setup's shell lines (B-795, security review F1, C-095): the function a user pastes
// into a shell's startup file. That file runs at every shell start, and an entry path can
// hold titles from a shared vault, so a path is printed only when every character is
// plainly safe; any other path falls back to the entry's id. Quoting is still done per
// shell, as a second guard.
import { usageError } from "./errors.js";

export const SHELLS = ["bash", "zsh", "fish", "powershell"] as const;
export type Shell = (typeof SHELLS)[number];

/** Preset and program names: they are printed unquoted as words */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Unicode letters and digits, ASCII space and . , : + @ / _ - (no quotes of any script) */
const SAFE_PATH = /^[\p{L}\p{N} .,:+@/_-]+$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when a path can be printed into a shell line as it is */
export function isSafePath(value: string): boolean {
    return typeof value === "string" && value !== "" && !value.startsWith("-") && SAFE_PATH.test(value);
}

/** bash and zsh: single quotes, where only ' needs care */
const posixQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
/** fish: inside single quotes \ and ' are escapes */
const fishQuote = (value: string) => `'${value.replace(/[\\']/g, "\\$&")}'`;
/** PowerShell: single quotes, where ' and the typographic single quotes all close the string */
const powershellQuote = (value: string) => `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`;

export interface ShellFunctionOptions {
    shell: Shell;
    preset: string;
    program: string;
    entry: { path?: string; id?: string };
    /** Put --allow-batch on the line (a .cmd program on Windows, such as npm), visibly */
    allowBatch?: boolean;
}

/**
 * One function named after the program that runs
 * `bcup run --preset <preset> --entry <path> -- <program> <its arguments>`
 * (or `--id <id>` when the path is not safe to print).
 */
export function shellFunction({ shell, preset, program, entry, allowBatch = false }: ShellFunctionOptions): string {
    if (!(SHELLS as ReadonlyArray<string>).includes(shell)) {
        throw usageError(`No shell named ${shell}: use ${SHELLS.join(", ")}`);
    }
    if (typeof preset !== "string" || !NAME.test(preset)) {
        throw usageError("A preset name is letters, digits, . _ and -, starting with a letter or digit");
    }
    if (typeof program !== "string" || !NAME.test(program)) {
        throw usageError("A program name is letters, digits, . _ and -, starting with a letter or digit");
    }
    let selector: [string, string];
    if (entry.path !== undefined && isSafePath(entry.path)) {
        selector = ["--entry", entry.path];
    } else if (entry.id !== undefined && UUID.test(entry.id)) {
        selector = ["--id", entry.id];
    } else if (entry.path !== undefined && entry.id === undefined) {
        throw usageError("The entry path has characters that cannot be printed safely into a shell line; give the entry's id");
    } else {
        throw usageError("Name the entry by a path or an id (a UUID)");
    }

    const batch = allowBatch ? ["--allow-batch"] : [];
    switch (shell) {
        case "bash":
        case "zsh": {
            // `function name {` is not open to alias expansion of the name, unlike `name() {`
            const words = ["command", "bcup", "run", "--preset", posixQuote(preset), selector[0], posixQuote(selector[1]), ...batch, "--", posixQuote(program)];
            return `function ${program} { ${words.join(" ")} "$@"; }`;
        }
        case "fish": {
            const words = ["command", "bcup", "run", "--preset", fishQuote(preset), selector[0], fishQuote(selector[1]), ...batch, "--", fishQuote(program)];
            return `function ${program}; ${words.join(" ")} $argv; end`;
        }
        case "powershell": {
            // PowerShell drops a bare -- when it calls a function or a script (npm's bcup.ps1), so it is quoted
            const words = ["bcup", "run", "--preset", powershellQuote(preset), selector[0], powershellQuote(selector[1]), ...batch, "'--'", powershellQuote(program)];
            return `function ${program} { ${words.join(" ")} @args }`;
        }
    }
}
