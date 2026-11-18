// bcup inject (B-773, C-091): fill {{ bcup://... }} placeholders in a template, like
// 1Password's `op inject` (C-080). Only placeholders whose content starts with bcup://
// are replaced; every other byte stays as it is. Every value comes from the daemon in one
// request, all or none, before anything is written.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { call, listVaults } from "./daemon.js";
import { CliError, usageError } from "./errors.js";
import { Context, Values, output } from "./commands.js";
import { parseReference, referenceRef } from "./run.js";
import { checkTarget, writeSecretFile } from "../library/secretFile.js";
import { DaemonCommand, ErrorCode, GetFieldPayload, ResolveEnvResponse, VaultDescription } from "../types.js";

const MAX_TEMPLATE = 10 * 1024 * 1024;

/** {{ bcup://... }} on one line; spaces around the reference are ignored */
const PLACEHOLDER = /\{\{\s*(bcup:\/\/[^\r\n]*?)\s*\}\}/g;

export interface Placeholder {
    start: number;
    end: number;
    reference: string;
    line: number;
    parts: Array<string>;
    field: string;
}

/** Every {{ bcup://... }} in the template, in order; a broken one names its line */
export function findPlaceholders(text: string, label: string): Array<Placeholder> {
    const found: Array<Placeholder> = [];
    let line = 1;
    let counted = 0;
    for (const match of text.matchAll(PLACEHOLDER)) {
        const start = match.index;
        for (let index = counted; index < start; index += 1) if (text[index] === "\n") line += 1;
        counted = start;
        const reference = match[1];
        let parsed;
        try {
            parsed = parseReference(reference);
        } catch (err) {
            throw usageError(`${label}:${line}: ${(err as Error).message}`);
        }
        if (!parsed) continue;
        found.push({ start, end: start + match[0].length, reference, line, ...parsed });
    }
    return found;
}

const text = (values: Values, name: string): string | undefined => (typeof values[name] === "string" ? (values[name] as string) : undefined);

const samePath = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

async function readTemplate(file: string): Promise<string> {
    let size: number;
    try {
        const info = await stat(file);
        if (!info.isFile()) throw usageError(`${file} is not a file`);
        size = info.size;
    } catch (err) {
        if (err instanceof CliError) throw err;
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new CliError(ErrorCode.NotFound, `No template ${file}`);
        throw new CliError(ErrorCode.Error, `Cannot read ${file}: ${code ?? (err as Error).message}`);
    }
    if (size > MAX_TEMPLATE) throw usageError(`${file} is over 10 MiB: a template that large is refused`);
    return readFile(file, "utf8");
}

export async function injectCommand(ctx: Context, _positionals: Array<string>, values: Values) {
    const input = text(values, "input");
    if (input === undefined || input.trim() === "") throw usageError("Name the template with --input <file>");
    const target = text(values, "output");
    if (target === undefined || target.trim() === "") {
        throw usageError("Name the result with --output <file>, or --output - to print it for a pipe");
    }
    const toStdout = target === "-";
    if (toStdout && ctx.json) throw usageError("--output - prints the filled template, so it cannot be combined with --json");
    const template = path.resolve(process.cwd(), input);
    const file = toStdout ? null : path.resolve(process.cwd(), target);
    if (file !== null && samePath(file, template)) throw usageError("The template cannot be its own output");

    // Everything that needs no secret first: a bad template or target never reaches the daemon
    const content = await readTemplate(template);
    const placeholders = findPlaceholders(content, input);
    const replace = file === null ? false : await checkTarget(file, values.force === true, "An inject output");

    let filled = content;
    if (placeholders.length > 0) {
        // One request, each reference once
        const vaults: Array<VaultDescription> = await listVaults();
        const unique = [...new Set(placeholders.map(item => item.reference))];
        const refs: Array<GetFieldPayload> = unique.map(reference => {
            const item = placeholders.find(placeholder => placeholder.reference === reference)!;
            return { ...referenceRef(vaults, item.parts, `${input}:${item.line}`), field: item.field };
        });
        const resolved = await call<ResolveEnvResponse>(DaemonCommand.ResolveEnv, { refs });
        const valueOf = new Map(unique.map((reference, index) => [reference, resolved.refs[index].value]));
        const pieces: Array<string> = [];
        let last = 0;
        for (const item of placeholders) {
            pieces.push(content.slice(last, item.start), valueOf.get(item.reference)!);
            last = item.end;
        }
        pieces.push(content.slice(last));
        filled = pieces.join("");
    }

    if (file === null) {
        process.stdout.write(filled);
        return;
    }
    console.error(`Warning: ${file} holds secrets in plain text. Keep it safe and delete it when done.`);
    await writeSecretFile(file, filled, replace);
    output(ctx, { output: file, references: placeholders.length }, () => console.log(`Wrote ${file}`));
}
