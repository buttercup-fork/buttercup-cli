// Master passwords never come from arguments (process lists show them): from
// --password-stdin, or a hidden prompt on a terminal (C-058).
import inquirer from "inquirer";
import { CliError, usageError } from "./errors.js";
import { ErrorCode } from "../types.js";

export interface PasswordOptions {
    fromStdin: boolean;
    /** Ask twice on a terminal (creating a vault) */
    confirm?: boolean;
}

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

export async function readPassword({ fromStdin, confirm = false }: PasswordOptions): Promise<string> {
    if (fromStdin) {
        // The first line; a trailing newline from `echo` or a file is not part of it
        const [line = ""] = (await readStdin()).split(/\r?\n/);
        if (line.length === 0) throw usageError("No password on stdin");
        return line;
    }
    if (!process.stdin.isTTY) {
        throw usageError("No terminal to ask for the password: pipe it in with --password-stdin");
    }
    const password = await prompt("Password:");
    if (password.length === 0) throw usageError("The password must not be empty");
    if (confirm && (await prompt("Password again:")) !== password) {
        throw new CliError(ErrorCode.Error, "The passwords do not match");
    }
    return password;
}
