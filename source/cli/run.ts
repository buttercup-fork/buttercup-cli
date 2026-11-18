// bcup run (B-772, C-090): start a program with secrets from the vault as environment
// variables, like 1Password's `op run` (C-080). Every value comes from the daemon in one
// request, all or none, before the program starts; the program runs without a shell.
import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import path from "node:path";
import { call, listVaults } from "./daemon.js";
import { CliError, usageError } from "./errors.js";
import { Context, Values, entryRef } from "./commands.js";
import { system32 } from "../library/which.js";
import { Preset, findPreset, presetAllows, programName } from "./presets.js";
import { DaemonCommand, EntryRef, ErrorCode, GetFieldPayload, ResolveEnvResponse, ResolveRef, VaultDescription } from "../types.js";

/** A name a program can read as an environment variable on every platform */
export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const REFERENCE_PREFIX = "bcup://";

/** Variables that make programs load other code: an --env entry may set them only with --allow-var */
const GUARDED = /^(PATH|PATHEXT|COMSPEC|NODE_OPTIONS|LD_.*|DYLD_.*)$/i;

/** Windows: what runs as it is, and what only through cmd.exe with --allow-batch */
const WINDOWS_PROGRAMS = [".com", ".exe"];
const WINDOWS_BATCH = [".bat", ".cmd"];
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/** cmd.exe cannot take these safely in an argument: %NAME% expands even inside quotes */
const UNSAFE_FOR_CMD = /[%!\r\n]/;
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

const FORWARDED_SIGNALS: Array<NodeJS.Signals> = ["SIGINT", "SIGTERM", "SIGHUP"];

export interface EnvLine {
    name: string;
    value: string;
    line: number;
}

/**
 * KEY=VALUE lines: comments (#), blank lines, an optional `export `, single or double
 * quotes around the value (taken as they are: no escapes, no ${VAR} expansion). Errors
 * name the file and line, never a value.
 */
export function parseEnvFile(text: string, label: string): Array<EnvLine> {
    const result: Array<EnvLine> = [];
    const seen = new Set<string>();
    text.split(/\r?\n/).forEach((raw, index) => {
        const line = index + 1;
        const where = `${label}:${line}`;
        let text = raw.trim();
        if (text === "" || text.startsWith("#")) return;
        if (/^export\s/.test(text)) text = text.slice(6).trimStart();
        const equals = text.indexOf("=");
        if (equals === -1) throw usageError(`${where}: expected NAME=value`);
        const name = text.slice(0, equals).trim();
        if (!VARIABLE_NAME.test(name)) {
            throw usageError(`${where}: not a variable name (letters, digits and _, not starting with a digit)`);
        }
        let value = text.slice(equals + 1).trim();
        const quote = value[0];
        if (quote === '"' || quote === "'") {
            if (value.length < 2 || value[value.length - 1] !== quote) throw usageError(`${where}: ${name} has an unclosed quote`);
            value = value.slice(1, -1);
        }
        if (seen.has(name)) throw usageError(`${where}: ${name} is set twice`);
        seen.add(name);
        result.push({ name, value, line });
    });
    return result;
}

/**
 * bcup://Vault/Group/.../Entry/field: null for any other value. Parts are URL-decoded,
 * so %2F is a / inside a title. The vault part may be left out with one vault.
 */
export function parseReference(value: string): { parts: Array<string>; field: string } | null {
    if (!value.startsWith(REFERENCE_PREFIX)) return null;
    const raw = value.slice(REFERENCE_PREFIX.length).split("/");
    if (raw.length < 3 || raw.some(part => part === "")) {
        throw usageError("A reference is bcup://Vault/Group/.../Entry/field");
    }
    let parts: Array<string>;
    try {
        parts = raw.map(part => decodeURIComponent(part));
    } catch {
        throw usageError("A reference has a broken %-escape");
    }
    return { parts: parts.slice(0, -1), field: parts[parts.length - 1] };
}

/**
 * --env beats --env-file beats the inherited environment. Two entries that set one name
 * is an error. On Windows names match without regard to case, and the last spelling wins.
 */
export function mergeEnvironment({
    platform,
    inherited,
    file,
    entries
}: {
    platform: NodeJS.Platform;
    inherited: Record<string, string | undefined>;
    file: Record<string, string>;
    entries: Array<Record<string, string>>;
}): Record<string, string> {
    const key = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
    const merged = new Map<string, [string, string]>();
    for (const [name, value] of Object.entries(inherited)) {
        if (value !== undefined) merged.set(key(name), [name, value]);
    }
    for (const [name, value] of Object.entries(file)) merged.set(key(name), [name, value]);
    const fromEntries = new Map<string, [string, string]>();
    for (const variables of entries) {
        for (const [name, value] of Object.entries(variables)) {
            if (fromEntries.has(key(name))) throw new CliError(ErrorCode.Ambiguous, `${name} is set by two --env entries`);
            fromEntries.set(key(name), [name, value]);
        }
    }
    for (const [name, pair] of fromEntries) merged.set(name, pair);
    return Object.fromEntries([...merged.values()]);
}

/** A shared vault must not make programs on this computer load other code */
export function checkEntryVariables(names: Array<string>, allowed: Array<string>) {
    const allow = new Set(allowed.map(name => name.toUpperCase()));
    for (const name of names) {
        if (GUARDED.test(name) && !allow.has(name.toUpperCase())) {
            throw usageError(`An --env entry sets ${name}, which can make programs run other code; allow it with --allow-var ${name}`);
        }
    }
}

function isFile(file: string, platform: NodeJS.Platform): boolean {
    try {
        if (platform !== "win32") accessSync(file, fsConstants.X_OK);
        return statSync(file).isFile();
    } catch {
        return false;
    }
}

function envValue(env: Record<string, string | undefined>, name: string, platform: NodeJS.Platform): string | undefined {
    if (platform !== "win32") return env[name];
    const match = Object.keys(env).find(key => key.toUpperCase() === name.toUpperCase());
    return match === undefined ? undefined : env[match];
}

/**
 * The program to start: in an absolute PATH folder (never the working folder, which
 * Windows would search first), or the path given. Windows: PATHEXT order; .exe and .com
 * run as they are, .bat and .cmd are flagged (they need cmd.exe), other extensions are
 * refused. null when nothing is found.
 */
export function findProgram(
    name: string,
    { platform, env, cwd }: { platform: NodeJS.Platform; env: Record<string, string | undefined>; cwd: string }
): { file: string; batch: boolean } | null {
    const windows = platform === "win32";
    const runnable = [...WINDOWS_PROGRAMS, ...WINDOWS_BATCH];
    let candidates = [name];
    if (windows) {
        const listed = (envValue(env, "PATHEXT", platform) || DEFAULT_PATHEXT)
            .split(";")
            .map(ext => ext.trim().toLowerCase())
            .filter(ext => ext.startsWith("."));
        const ext = path.extname(name).toLowerCase();
        if (runnable.includes(ext)) {
            candidates = [name];
        } else if (ext !== "" && listed.includes(ext)) {
            throw usageError(`bcup run starts .exe and .com programs, and .bat or .cmd with --allow-batch; not ${ext}`);
        } else {
            candidates = listed.filter(item => runnable.includes(item)).map(item => `${name}${item}`);
        }
    }
    const found = (file: string) => ({ file, batch: windows && WINDOWS_BATCH.includes(path.extname(file).toLowerCase()) });
    const hasFolder = name.includes("/") || (windows && name.includes("\\"));
    if (hasFolder) {
        for (const candidate of candidates) {
            const file = path.resolve(cwd, candidate);
            if (isFile(file, platform)) return found(file);
        }
        return null;
    }
    for (const dir of (envValue(env, "PATH", platform) ?? "").split(windows ? ";" : ":")) {
        if (!path.isAbsolute(dir)) continue;
        for (const candidate of candidates) {
            const file = path.join(dir, candidate);
            if (isFile(file, platform)) return found(file);
        }
    }
    return null;
}

/** One cmd.exe argument, escaped twice: a .cmd shim (npm's) has cmd parse it again (spike, B-772) */
function escapeForCmd(arg: string): string {
    let escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
    escaped = `"${escaped}"`;
    return escaped.replace(CMD_META, "^$1").replace(CMD_META, "^$1");
}

/** The command line for cmd.exe /d /v:off /s /c "<line>" that runs a .bat or .cmd */
export function batchCommandLine(file: string, args: Array<string>): string {
    if (UNSAFE_FOR_CMD.test(file)) throw usageError("The batch file's path has %, ! or a line break, which cmd.exe cannot take safely");
    args.forEach((arg, index) => {
        if (UNSAFE_FOR_CMD.test(arg)) {
            throw usageError(`Argument ${index + 1} has %, ! or a line break, which cannot be passed safely to a .bat or .cmd file`);
        }
    });
    return [file.replace(CMD_META, "^$1"), ...args.map(escapeForCmd)].join(" ");
}

/** The program's exit code, or 128 + the signal's number when a signal ended it */
export function exitCodeFor(code: number | null, signal: NodeJS.Signals | null): number {
    if (code !== null) return code;
    const number = signal ? osConstants.signals[signal] : undefined;
    return number === undefined ? 1 : 128 + number;
}

const list = (value: unknown): Array<string> => (Array.isArray(value) ? value : typeof value === "string" ? [value] : []);

/** Vault, then group titles and the entry title: the vault part may be left out with one vault */
export function referenceRef(vaults: Array<VaultDescription>, parts: Array<string>, label: string): EntryRef {
    let vault = vaults.find(item => item.name === parts[0]);
    let titles = parts.slice(1);
    if (!vault) {
        if (vaults.length !== 1) throw new CliError(ErrorCode.NotFound, `${label}: no vault named ${parts[0]}`);
        vault = vaults[0];
        titles = parts;
    }
    if (titles.length < 2) throw usageError(`${label}: a reference needs a group and an entry: bcup://Vault/Group/Entry/field`);
    return { id: vault.id, path: titles };
}

function readEnvFile(file: string): Array<EnvLine> {
    let text: string;
    try {
        text = readFileSync(file, "utf8");
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new CliError(ErrorCode.NotFound, `No env file ${file}`);
        throw new CliError(ErrorCode.Error, `Cannot read ${file}: ${code ?? (err as Error).message}`);
    }
    return parseEnvFile(text, file);
}

/** Starts the program and resolves its exit code; bcup prints nothing once it runs */
function start(
    program: { file: string; batch: boolean },
    args: Array<string>,
    env: Record<string, string>
): Promise<number> {
    let child: ReturnType<typeof spawn>;
    if (program.batch) {
        const cmd = system32("cmd.exe");
        if (!cmd) throw new CliError(ErrorCode.Error, "cmd.exe not found in System32");
        const line = batchCommandLine(program.file, args);
        child = spawn(cmd, ["/d", "/v:off", "/s", "/c", `"${line}"`], { stdio: "inherit", env, windowsVerbatimArguments: true });
    } else {
        child = spawn(program.file, args, { stdio: "inherit", env });
    }
    return new Promise((resolve, reject) => {
        const handlers = new Map<NodeJS.Signals, () => void>();
        for (const signal of FORWARDED_SIGNALS) {
            const handler = () => {
                // A terminal's Ctrl+C already reaches the program (same process group, or
                // the same console on Windows): passing it on would make it a second one
                if (signal === "SIGINT" && (process.platform === "win32" || process.stdin.isTTY)) return;
                child.kill(signal);
            };
            handlers.set(signal, handler);
            process.on(signal, handler);
        }
        const cleanup = () => {
            for (const [signal, handler] of handlers) process.off(signal, handler);
        };
        child.on("error", err => {
            cleanup();
            const code = (err as NodeJS.ErrnoException).code;
            reject(new CliError(code === "ENOENT" ? ErrorCode.NotFound : ErrorCode.Error, `Cannot start ${program.file}: ${code ?? err.message}`));
        });
        child.on("exit", (code, signal) => {
            cleanup();
            resolve(exitCodeFor(code, signal));
        });
    });
}

export async function runCommand(_ctx: Context, programArgs: Array<string>, values: Values): Promise<number> {
    const [name, ...args] = programArgs;
    if (name === undefined || name === "") {
        throw usageError("Name a program after --: bcup run [--env <entry>] [--env-file <file>] -- <program> [args...]");
    }
    const allowBatch = values["allow-batch"] === true;
    const allowVars = list(values["allow-var"]);
    for (const variable of allowVars) {
        if (!VARIABLE_NAME.test(variable)) throw usageError(`--allow-var takes a variable name, not ${variable}`);
    }

    // --preset (B-795): checked before anything reaches the daemon
    const presetName = typeof values.preset === "string" ? values.preset : undefined;
    const entryPath = typeof values.entry === "string" ? values.entry : undefined;
    const entryID = typeof values.id === "string" ? values.id : undefined;
    if (presetName === undefined && (entryPath !== undefined || entryID !== undefined)) {
        throw usageError("--entry and --id name the entry of a --preset");
    }
    let preset: Preset | null = null;
    if (presetName !== undefined) {
        if ((entryPath === undefined) === (entryID === undefined)) {
            throw usageError("--preset needs its entry: --entry <path> or --id <id>, not both");
        }
        preset = findPreset(presetName);
        if (!presetAllows(preset, name)) {
            throw usageError(`The ${preset.name} preset is for ${(preset.programs ?? []).join(", ")}, not ${programName(name)}`);
        }
    }
    // A first argument outside the preset's commands gets no values, and the daemon is not asked (F2)
    const presetActive = preset !== null && (preset.commands === undefined || preset.commands.includes(args[0] ?? ""));

    // Everything that needs no secret first: a bad file or program never reaches the daemon
    const program = findProgram(name, { platform: process.platform, env: process.env, cwd: process.cwd() });
    if (!program) throw new CliError(ErrorCode.NotFound, `${name} not found on PATH`);
    if (program.batch) {
        if (!allowBatch) {
            throw usageError(`${path.basename(program.file)} is a batch file, which runs through cmd.exe: allow it with --allow-batch`);
        }
        batchCommandLine(program.file, args);
    }
    const fileValues: Record<string, string> = {};
    for (const file of list(values["env-file"])) {
        for (const { name: variable, value } of readEnvFile(file)) fileValues[variable] = value;
    }
    const inherited: Record<string, string | undefined> = { ...process.env };
    if (preset) {
        // Every name of the preset's credential goes, so a missing optional field leaves nothing behind (F3)
        const windows = process.platform === "win32";
        const key = (item: string) => (windows ? item.toUpperCase() : item);
        const names = new Set([...Object.keys(preset.variables), ...(preset.clear ?? [])].map(key));
        for (const variable of Object.keys(inherited)) {
            if (names.has(key(variable))) delete inherited[variable];
        }
    }

    // References in the env files and the inherited environment, in one request with the entries
    const pending: Array<{ target: Record<string, string | undefined>; name: string }> = [];
    const refs: Array<GetFieldPayload> = [];
    let vaults: Array<VaultDescription> | null = null;
    for (const [target, label] of [[fileValues, "--env-file"], [inherited, "environment"]] as const) {
        for (const [variable, value] of Object.entries(target)) {
            if (value === undefined) continue;
            let reference;
            try {
                reference = parseReference(value);
            } catch (err) {
                throw usageError(`${variable} (${label}): ${(err as Error).message}`);
            }
            if (!reference) continue;
            vaults ??= await listVaults();
            refs.push({ ...referenceRef(vaults, reference.parts, variable), field: reference.field });
            pending.push({ target, name: variable });
        }
    }
    const entries: Array<EntryRef> = [];
    for (const target of list(values.env)) entries.push(await entryRef([target], {}, "run --env"));

    // The preset's fields of its one entry, in the same request (only the fields it maps)
    const presetRefs: Array<ResolveRef & { variable: string }> = [];
    if (preset && presetActive) {
        const ref = await entryRef(entryPath !== undefined ? [entryPath] : [], entryID !== undefined ? { id: entryID } : {}, "run --preset");
        for (const [variable, spec] of Object.entries(preset.variables)) {
            presetRefs.push({ ...ref, field: spec.field, ...(spec.optional ? { optional: true } : {}), variable });
        }
    }

    let entryVariables: Array<Record<string, string>> = [];
    if (entries.length + refs.length + presetRefs.length > 0) {
        const request = [...refs, ...presetRefs.map(({ variable: _variable, ...ref }) => ref)];
        const resolved = await call<ResolveEnvResponse>(DaemonCommand.ResolveEnv, { entries, refs: request });
        resolved.refs.slice(0, refs.length).forEach(({ value }, index) => (pending[index].target[pending[index].name] = value as string));
        entryVariables = resolved.entries.map(item => item.variables);
        for (const variables of entryVariables) checkEntryVariables(Object.keys(variables), allowVars);
        if (presetRefs.length > 0) {
            // Ranks like --env: a name set by both is an error in mergeEnvironment
            const fromPreset: Record<string, string> = {};
            resolved.refs.slice(refs.length).forEach(({ present, value }, index) => {
                if (present && value !== undefined) fromPreset[presetRefs[index].variable] = value;
            });
            entryVariables.push(fromPreset);
        }
    }
    const env = mergeEnvironment({ platform: process.platform, inherited, file: fileValues, entries: entryVariables });
    return start(program, args, env);
}
