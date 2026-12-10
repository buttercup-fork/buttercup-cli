// Master passwords never come from arguments (process lists show them): from
// --password-stdin, or a hidden prompt on a terminal (C-058).
import inquirer from "inquirer";
import { CliError, usageError } from "./errors.js";
import { ErrorCode } from "../types.js";

export interface PasswordOptions {
    fromStdin: boolean;
    /** Ask twice on a terminal (creating a vault) */
    confirm?: boolean;
    /** What the terminal prompt asks for: the vault's master password unless set (B-897) */
    label?: string;
}

const VAULT_PASSWORD = "Vault password";

async function readStdin(): Promise<string> {
    const chunks: Array<Buffer> = [];
    for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
    }
    return Buffer.concat(chunks).toString("utf8");
}

async function prompt(message: string): Promise<string> {
    const { value } = await inquirer.prompt<{ value: string }>([
        { type: "password", name: "value", message, mask: "*" }
    ]);
    return value;
}

/**
 * A secret field value (step 3c): all of stdin less one final newline (notes can span
 * lines), or a hidden prompt on a terminal, asked twice
 */
export async function readSecretValue(fromStdin: boolean, field: string): Promise<string> {
    if (fromStdin) {
        const value = (await readStdin()).replace(/\r?\n$/, "");
        if (value.length === 0) throw usageError("No value on stdin");
        return value;
    }
    if (!process.stdin.isTTY) {
        throw usageError("No terminal to ask for the value: pipe it in with --stdin, or use --generate");
    }
    const value = await prompt(`${field}:`);
    if (value.length === 0) throw usageError("The value must not be empty");
    if ((await prompt(`${field} again:`)) !== value) throw new CliError(ErrorCode.Error, "The values do not match");
    return value;
}

/** A yes on a terminal, for what cannot be undone; --yes answers it in scripts */
export async function confirmOrYes(yes: boolean, question: string): Promise<void> {
    if (yes) return;
    if (!process.stdin.isTTY) throw usageError("This cannot be undone: add --yes to confirm without a terminal");
    const { ok } = await inquirer.prompt<{ ok: boolean }>([{ type: "confirm", name: "ok", message: question, default: false }]);
    if (!ok) throw new CliError(ErrorCode.Error, "Cancelled");
}

/**
 * The master password and a WebDAV password (C-059): two hidden prompts on a terminal,
 * or two lines of stdin, master first
 */
export async function readPasswordPair({ fromStdin, confirm = false }: PasswordOptions): Promise<[string, string]> {
    if (fromStdin) {
        const [master = "", second = ""] = (await readStdin()).split(/\r?\n/);
        if (master.length === 0) throw usageError("No password on stdin");
        if (second.length === 0) throw usageError("No WebDAV password on the second line of stdin");
        return [master, second];
    }
    const master = await readPassword({ fromStdin: false, confirm });
    const webdav = await prompt("WebDAV password:");
    if (webdav.length === 0) throw usageError("The WebDAV password must not be empty");
    return [master, webdav];
}

export async function readPassword({ fromStdin, confirm = false, label = VAULT_PASSWORD }: PasswordOptions): Promise<string> {
    if (fromStdin) {
        // The first line; a trailing newline from `echo` or a file is not part of it
        const [line = ""] = (await readStdin()).split(/\r?\n/);
        if (line.length === 0) throw usageError("No password on stdin");
        return line;
    }
    if (!process.stdin.isTTY) {
        throw usageError("No terminal to ask for the password: pipe it in with --password-stdin");
    }
    const password = await prompt(`${label}:`);
    if (password.length === 0) throw usageError("The password must not be empty");
    if (confirm && (await prompt(`${label} again:`)) !== password) {
        throw new CliError(ErrorCode.Error, "The passwords do not match");
    }
    return password;
}
