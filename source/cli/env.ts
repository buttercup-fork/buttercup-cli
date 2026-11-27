// bcup env import / env show (B-774, C-092): a plaintext .env into an entry's custom
// fields for bcup run --env, and back. Import never prints a value; show prints names
// unless --reveal.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { call } from "./daemon.js";
import { CliError, usageError } from "./errors.js";
import { Context, Values, entryRef, output } from "./commands.js";
import { parseEnvFile } from "./run.js";
import { safeText } from "../library/terminal.js";
import { DaemonCommand, EnvImportResponse, ErrorCode, NOT_VARIABLE_NAMES, ResolveEnvResponse } from "../types.js";

/** The daemon takes requests up to 1 MiB */
const MAX_ENV_FILE = 1024 * 1024;

/**
 * NAME=value as bcup run --env-file reads it back: double quotes when the value starts
 * or ends with a space or starts with a quote (the parser strips one outer pair and
 * nothing else). A line break cannot be one line.
 */
export function formatEnvLine(name: string, value: string): string {
    if (/[\r\n]/.test(value)) throw usageError(`${name} has a line break, which one .env line cannot hold: use --json`);
    const quote = /^\s|\s$/.test(value) || value.startsWith('"') || value.startsWith("'");
    return `${name}=${quote ? `"${value}"` : value}`;
}

async function readEnvInput(input: string): Promise<string> {
    const file = path.resolve(process.cwd(), input);
    try {
        const info = await stat(file);
        if (!info.isFile()) throw usageError(`${input} is not a file`);
        if (info.size > MAX_ENV_FILE) throw usageError(`${input} is over 1 MiB`);
        return await readFile(file, "utf8");
    } catch (err) {
        if (err instanceof CliError) throw err;
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new CliError(ErrorCode.NotFound, `No file ${input}`);
        throw new CliError(ErrorCode.Error, `Cannot read ${input}: ${code ?? (err as Error).message}`);
    }
}

export async function envImport(ctx: Context, positionals: Array<string>, values: Values) {
    const input = typeof values.input === "string" ? values.input : undefined;
    if (input === undefined || input.trim() === "") throw usageError("Name the .env file with --input <file>");
    const lines = parseEnvFile(await readEnvInput(input), input);
    if (lines.length === 0) throw usageError(`${input} has no variables`);
    const variables: Record<string, string> = {};
    for (const { name, value, line } of lines) {
        if (NOT_VARIABLE_NAMES.includes(name)) throw usageError(`${input}:${line}: ${name} is a built-in field, not a variable`);
        if (value.startsWith("bcup://")) {
            throw usageError(`${input}:${line}: ${name} is a bcup:// reference: keep references in an env file for bcup run --env-file`);
        }
        variables[name] = value;
    }
    const ref = await entryRef(positionals, values, "env import");
    const result = await call<EnvImportResponse>(DaemonCommand.EnvImport, {
        ...ref,
        variables,
        create: values.create === true,
        replace: values.replace === true
    });
    output(ctx, result, () => {
        const parts = [["added", result.added], ["replaced", result.replaced], ["unchanged", result.unchanged]]
            .filter(([, names]) => names.length > 0)
            .map(([label, names]) => `${label} ${(names as Array<string>).join(", ")}`);
        console.log(`Imported ${lines.length} variables into ${safeText(result.path)}: ${parts.join("; ")}`);
    });
    console.error(`Delete ${input} now: it still holds these values in plain text.`);
}

export async function envShow(ctx: Context, positionals: Array<string>, values: Values) {
    const reveal = values.reveal === true;
    const ref = await entryRef(positionals, values, "env show");
    const result = await call<ResolveEnvResponse>(DaemonCommand.ResolveEnv, { entries: [ref], namesOnly: !reveal });
    const { vault, entry, names, variables } = result.entries[0];
    if (!reveal) {
        output(ctx, { vault, entry, names }, () => names.forEach(name => console.log(name)));
        return;
    }
    // Every line first: a value that cannot be shown stops before anything is printed
    const text = ctx.json ? "" : Object.entries(variables).map(([name, value]) => `${formatEnvLine(name, value)}\n`).join("");
    output(ctx, { vault, entry, variables }, () => process.stdout.write(text));
}
