// Presets for bcup run --preset and bcup setup (B-795, C-093, C-094, C-095): which entry
// fields become which environment variables for one tool. Presets are data: the shipped
// ones are below, and a user adds more as <config folder>/presets/<name>.json.
//
// The checks here guard against mistakes, not attackers (C-093): any process of the user
// can ask the unlocked daemon for any entry. What they keep out: loader variables (a shared
// vault must not make programs run other code) and variables that choose where a
// credential is sent (F4).
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { CliError, usageError } from "./errors.js";
import { VARIABLE_NAME } from "./run.js";
import { getConfigDirectory } from "../library/config.js";
import { ErrorCode } from "../types.js";

export interface PresetVariable {
    /** password, username, url, notes, or a custom field's exact name */
    field: string;
    optional?: boolean;
}

export interface Preset {
    name: string;
    /** The programs it is for, or null for any program */
    programs: Array<string> | null;
    variables: Record<string, PresetVariable>;
    /** More names of the same credential: removed from the program's environment */
    clear?: Array<string>;
    /** The only first arguments that get the values (publish tokens, F2) */
    commands?: Array<string>;
    /** Shown by bcup setup */
    note?: string;
}

export type PresetSource = "builtin" | "user";

/** Preset, program and command names: letters, digits, . _ - */
export const PRESET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Never from a preset: they make programs load other code */
const LOADER = /^(PATH|PATHEXT|COMSPEC|NODE_OPTIONS|LD_.*|DYLD_.*)$/i;
/** Never from a preset: they choose where a credential goes (F4) */
const DESTINATION = /^(.*_)?(HOST|HOSTNAME|URL|URI|ENDPOINT|SERVER)$/i;

const PRESET_KEYS = new Set(["programs", "variables", "clear", "commands", "note"]);
const VARIABLE_KEYS = new Set(["field", "optional"]);

const token = (variable: string, extra: Partial<Preset> = {}) => ({ variables: { [variable]: { field: "password" } }, ...extra });

/**
 * Shipped presets (C-094), each from the tool's own documentation read 2026-11-19; each
 * sets the name its tool ranks first.
 */
export const BUILTIN_PRESETS: ReadonlyArray<Preset> = [
    { name: "gh", programs: ["gh"], ...token("GH_TOKEN"), clear: ["GITHUB_TOKEN"] },
    { name: "gh-enterprise", programs: ["gh"], ...token("GH_ENTERPRISE_TOKEN"), clear: ["GITHUB_ENTERPRISE_TOKEN"] },
    {
        name: "aws",
        programs: ["aws"],
        variables: {
            AWS_ACCESS_KEY_ID: { field: "username" },
            AWS_SECRET_ACCESS_KEY: { field: "password" },
            AWS_SESSION_TOKEN: { field: "AWS_SESSION_TOKEN", optional: true }
        }
    },
    {
        name: "npm",
        programs: ["npm"],
        ...token("NPM_TOKEN"),
        commands: ["publish", "unpublish", "deprecate", "dist-tag", "access", "owner", "whoami"],
        note: "npm reads the token through your .npmrc: add the line //registry.npmjs.org/:_authToken=${NPM_TOKEN} once. On Windows npm is a .cmd file: run bcup setup again with --allow-batch."
    },
    { name: "glab", programs: ["glab"], ...token("GITLAB_TOKEN"), clear: ["GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"] },
    {
        name: "cargo",
        programs: ["cargo"],
        ...token("CARGO_REGISTRY_TOKEN"),
        commands: ["publish", "yank", "owner"],
        note: "cargo's documentation does not say whether this beats a token saved by cargo login."
    },
    {
        name: "twine",
        programs: ["twine"],
        variables: { TWINE_PASSWORD: { field: "password" }, TWINE_USERNAME: { field: "username", optional: true } },
        commands: ["upload"],
        note: "For a PyPI API token the username is __token__. twine's documentation does not say whether this beats a .pypirc file."
    },
    {
        name: "wrangler",
        programs: ["wrangler"],
        variables: { CLOUDFLARE_API_TOKEN: { field: "password" }, CLOUDFLARE_ACCOUNT_ID: { field: "CLOUDFLARE_ACCOUNT_ID", optional: true } },
        note: "wrangler's documentation does not say whether this beats wrangler login."
    },
    {
        name: "doctl",
        programs: ["doctl"],
        ...token("DIGITALOCEAN_ACCESS_TOKEN"),
        note: "doctl uses it only in the default context, and doctl auth init would save it to its config."
    },
    { name: "flyctl", programs: ["flyctl", "fly"], ...token("FLY_ACCESS_TOKEN"), clear: ["FLY_API_TOKEN"] },
    {
        name: "netlify",
        programs: ["netlify", "ntl"],
        ...token("NETLIFY_AUTH_TOKEN"),
        note: "Netlify's documentation does not say whether this beats netlify login."
    },
    { name: "heroku", programs: ["heroku"], ...token("HEROKU_API_KEY") },
    {
        name: "sentry-cli",
        programs: ["sentry-cli"],
        ...token("SENTRY_AUTH_TOKEN"),
        clear: ["SENTRY_API_KEY"],
        note: "sentry-cli's documentation does not say whether this beats a .sentryclirc file."
    },
    { name: "terraform", programs: ["terraform"], ...token("TF_TOKEN_app_terraform_io") },
    { name: "openai", programs: null, ...token("OPENAI_API_KEY") },
    { name: "anthropic", programs: null, ...token("ANTHROPIC_API_KEY") },
    { name: "huggingface", programs: null, ...token("HF_TOKEN") }
];

function checkVariableName(name: unknown, where: string): string {
    if (typeof name !== "string" || !VARIABLE_NAME.test(name)) throw usageError(`${where}: ${String(name)} is not a variable name`);
    if (LOADER.test(name)) throw usageError(`${where}: a preset cannot set ${name}, which can make programs run other code`);
    if (DESTINATION.test(name)) throw usageError(`${where}: a preset cannot set ${name}, which chooses where a credential is sent`);
    return name;
}

function checkNames(value: unknown, key: string, where: string): Array<string> {
    if (!Array.isArray(value) || value.length === 0 || !value.every(item => typeof item === "string" && PRESET_NAME.test(item))) {
        throw usageError(`${where}: ${key} is a list of names (letters, digits, . _ -)`);
    }
    return value;
}

/** A preset from data, checked; `where` names it in errors (the file for a user preset) */
export function validatePreset(data: unknown, name: string, where = name): Preset {
    if (typeof name !== "string" || !PRESET_NAME.test(name)) throw usageError(`${where}: a preset name is letters, digits, . _ and -`);
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw usageError(`${where}: a preset is a JSON object`);
    const input = data as Record<string, unknown>;
    for (const key of Object.keys(input)) {
        if (!PRESET_KEYS.has(key)) throw usageError(`${where}: unknown key ${key} (${[...PRESET_KEYS].join(", ")})`);
    }
    const programs = input.programs === null ? null : checkNames(input.programs, "programs", where);
    if (typeof input.variables !== "object" || input.variables === null || Array.isArray(input.variables)) {
        throw usageError(`${where}: variables maps each variable name to { "field": ... }`);
    }
    const variables: Record<string, PresetVariable> = {};
    for (const [variable, spec] of Object.entries(input.variables as Record<string, unknown>)) {
        checkVariableName(variable, where);
        if (typeof spec !== "object" || spec === null || Array.isArray(spec)) throw usageError(`${where}: ${variable} needs { "field": ... }`);
        const fields = spec as Record<string, unknown>;
        for (const key of Object.keys(fields)) {
            if (!VARIABLE_KEYS.has(key)) throw usageError(`${where}: ${variable} has an unknown key ${key} (field, optional)`);
        }
        if (typeof fields.field !== "string" || fields.field === "") throw usageError(`${where}: ${variable} needs a field name`);
        if (fields.optional !== undefined && typeof fields.optional !== "boolean") throw usageError(`${where}: ${variable}: optional is true or false`);
        variables[variable] = fields.optional === undefined ? { field: fields.field } : { field: fields.field, optional: fields.optional };
    }
    if (Object.keys(variables).length === 0) throw usageError(`${where}: a preset sets at least one variable`);
    const preset: Preset = { name, programs, variables };
    if (input.clear !== undefined) {
        if (!Array.isArray(input.clear) || input.clear.length === 0) throw usageError(`${where}: clear is a list of variable names`);
        preset.clear = input.clear.map(item => checkVariableName(item, where));
    }
    if (input.commands !== undefined) preset.commands = checkNames(input.commands, "commands", where);
    if (input.note !== undefined) {
        if (typeof input.note !== "string") throw usageError(`${where}: note is text`);
        preset.note = input.note;
    }
    return preset;
}

export function getPresetDirectory(): string {
    return path.join(getConfigDirectory(), "presets");
}

/** Shipped presets and the user's, checked; any broken user file is an error naming it */
export function loadPresets(): Array<Preset & { source: PresetSource }> {
    const result: Array<Preset & { source: PresetSource }> = BUILTIN_PRESETS.map(preset => ({ ...preset, source: "builtin" }));
    const builtin = new Set(BUILTIN_PRESETS.map(preset => preset.name));
    const dir = getPresetDirectory();
    let files: Array<string>;
    try {
        files = readdirSync(dir).filter(file => file.endsWith(".json")).sort();
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return result;
        throw new CliError(ErrorCode.Error, `Cannot read ${dir}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
    for (const file of files) {
        const full = path.join(dir, file);
        const name = file.slice(0, -".json".length);
        if (builtin.has(name)) throw usageError(`${full}: ${name} is a shipped preset; give yours another name`);
        let data: unknown;
        try {
            data = JSON.parse(readFileSync(full, "utf8"));
        } catch (err) {
            throw usageError(`${full}: not valid JSON (${(err as Error).message})`);
        }
        result.push({ ...validatePreset(data, name, full), source: "user" });
    }
    return result;
}

export function findPreset(name: string): Preset & { source: PresetSource } {
    const preset = loadPresets().find(item => item.name === name);
    if (!preset) throw new CliError(ErrorCode.NotFound, `No preset named ${name} (see bcup preset list)`);
    return preset;
}

/** The program's name as a preset lists it: base name; on Windows without case or ending */
export function programName(program: string, platform: NodeJS.Platform = process.platform): string {
    if (platform !== "win32") return path.posix.basename(program);
    const base = path.win32.basename(program).toLowerCase();
    return base.replace(/\.(exe|cmd|bat|com)$/, "");
}

/** Is this program one the preset is for? */
export function presetAllows(preset: Preset, program: string, platform: NodeJS.Platform = process.platform): boolean {
    if (preset.programs === null) return true;
    const name = programName(program, platform);
    return preset.programs.some(item => (platform === "win32" ? item.toLowerCase() === name : item === name));
}
