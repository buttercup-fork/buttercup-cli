// Credential helpers (B-805, C-098): docker, git and AWS ask bcup for a token through
// their own protocols. The user names the entry for each registry, host or profile
// (never matched by URL); helpers only read; they never prompt, never start the daemon
// and never renew its idle timer; nothing they print to stderr holds a value or a title.
//
// The design review's requirements (card B-805):
// - H1: the printed git and AWS lines name node and bcup by absolute path, so a bcup.exe
//   in the tool's working folder cannot run instead (Windows searches it first)
// - H2: helper requests carry renew: false
// - H3: AWS gets an Expiration 15 minutes ahead, so a locked vault takes effect
// - H4, H5: exact registry and host matching; values with a line break or NUL refused
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { call } from "./daemon.js";
import { CliError, usageError } from "./errors.js";
import { Context, Values, entryRef, output } from "./commands.js";
import { daemonRunning, sendMessage } from "../client/request.js";
import { ensurePrivateConfigDirectory, writePrivateFile } from "../library/daemonFile.js";
import { getConfigDirectory } from "../library/config.js";
import { HELPERS_FILE_NAME } from "../symbols.js";
import { DaemonCommand, DaemonResponseStatus, ErrorCode, ResolveEnvResponse, ResolveRef } from "../types.js";

/** Entry ids as core makes them (UUIDs); nothing else goes into a printed line */
const ENTRY_ID = /^[A-Za-z0-9-]{1,64}$/;
/** A host name with an optional port, lower case; no user, path, IPv6 or trailing dot */
const HOST = /^(?=.{1,253}(:|$))[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/;
/** AWS profile names in the line we print */
const PROFILE = /^[A-Za-z0-9_.-]{1,64}$/;
/** Largest stdin a helper reads (git limits a line to 65535 bytes) */
const MAX_INPUT = 64 * 1024;
/** How long AWS may keep the keys before it asks again (H3) */
export const AWS_EXPIRY_MS = 15 * 60 * 1000;
/** docker-credential-helpers' own text: docker reads it as "nothing stored here" */
export const DOCKER_NOT_FOUND = "credentials not found in native keychain";
/** Docker Hub's other names */
const DOCKER_HUB = new Set(["index.docker.io", "registry-1.docker.io"]);

const UNAVAILABLE = "bcup: the entry is not available: is its vault unlocked (bcup unlock)?";

/** What a helper prints when it cannot answer; never a value or a vault title */
export class HelperUnavailable extends Error {}

// ---- matching (H4, H5) --------------------------------------------------------

/** A docker server address as a registry key, or null when it is not one we match */
export function normaliseRegistry(raw: string): string | null {
    let value = raw.trim();
    if (/^https:\/\//i.test(value)) value = value.slice("https://".length);
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return null;
    const host = value.split("/")[0].toLowerCase();
    if (!HOST.test(host)) return null;
    return DOCKER_HUB.has(host) ? "docker.io" : host;
}

/** The host of an https:// URL given to bcup helper git, or a usage error */
export function gitHostOf(url: string): string {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw usageError(`Not a URL: give the server as https://host, for example https://example.com`);
    }
    if (parsed.protocol !== "https:") throw usageError("Only https:// servers: git would send the token in plain text otherwise");
    if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== "/" && parsed.pathname !== "")) {
        throw usageError("Give the server only, as https://host[:port], without a user, path or query");
    }
    if (!HOST.test(parsed.host)) throw usageError("That host name cannot be used here");
    return parsed.host;
}

/** key=value lines up to a blank line or the end, as git sends them */
export function parseGitInput(text: string): Map<string, string> {
    const attributes = new Map<string, string>();
    for (const line of text.split("\n")) {
        const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
        if (clean === "") break;
        const equals = clean.indexOf("=");
        if (equals <= 0) continue;
        const key = clean.slice(0, equals);
        if (!attributes.has(key)) attributes.set(key, clean.slice(equals + 1));
    }
    return attributes;
}

/** The git answer, or null when a value cannot travel in git's format (H5) */
export function gitAnswer(username: string, password: string, expiry?: string): string | null {
    const lines: Array<[string, string]> = [["username", username], ["password", password]];
    if (expiry !== undefined && /^[0-9]{1,12}$/.test(expiry)) lines.push(["password_expiry_utc", expiry]);
    if (lines.some(([, value]) => /[\r\n\0]/.test(value))) return null;
    return lines.map(([key, value]) => `${key}=${value}\n`).join("");
}

export function awsAnswer(keyID: string, secret: string, sessionToken: string | undefined, now: number): string {
    const answer: Record<string, string | number> = { Version: 1, AccessKeyId: keyID, SecretAccessKey: secret };
    if (sessionToken !== undefined) answer.SessionToken = sessionToken;
    answer.Expiration = new Date(now + AWS_EXPIRY_MS).toISOString();
    return JSON.stringify(answer);
}

// ---- talking to the daemon --------------------------------------------------

/** Read fields of one entry by id: no daemon start, no timer renewal (H2), no titles out */
export async function helperFields(entryID: string, fields: Array<{ field: string; optional?: boolean }>): Promise<Array<string | undefined>> {
    if (!ENTRY_ID.test(entryID)) throw new HelperUnavailable("bcup: --id is not an entry id");
    if (!(await daemonRunning())) throw new HelperUnavailable(UNAVAILABLE);
    const refs: Array<ResolveRef> = fields.map(({ field, optional }) => ({ entryID, field, ...(optional ? { optional: true } : {}) }));
    let response;
    try {
        response = await sendMessage({ type: DaemonCommand.ResolveEnv, payload: { refs }, renew: false });
    } catch {
        throw new HelperUnavailable(UNAVAILABLE);
    }
    if (response.status !== DaemonResponseStatus.OK) {
        // The daemon's own message can carry an entry title from a shared vault: not printed
        if (response.code === ErrorCode.NotFound) {
            throw new HelperUnavailable(`bcup: entry ${entryID} is not in an unlocked vault, or lacks a field it needs (bcup unlock; bcup get --id ${entryID})`);
        }
        throw new HelperUnavailable("bcup: the daemon could not answer");
    }
    return (response.payload as ResolveEnvResponse).refs.map(ref => (ref.present ? ref.value : undefined));
}

async function readStdin(): Promise<string> {
    const chunks: Array<Buffer> = [];
    let size = 0;
    for await (const chunk of process.stdin) {
        size += (chunk as Buffer).length;
        if (size > MAX_INPUT) throw new HelperUnavailable("bcup: input too large");
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
}

// ---- the helpers themselves -------------------------------------------------

/**
 * bcup credential git --host <host> --id <id> <action>: git's credential helper.
 * Only get answers; store, erase and anything else are ignored, as git asks. A request
 * for another host or protocol gets no answer, so git goes on to its next helper.
 */
export async function credentialGit(_ctx: Context, [action]: Array<string>, values: Values): Promise<number> {
    const host = typeof values.host === "string" ? values.host : "";
    const id = typeof values.id === "string" ? values.id : "";
    if (!HOST.test(host) || !ENTRY_ID.test(id)) throw usageError("bcup credential git needs --host <host> and --id <entry id> (bcup helper git prints the line)");
    let input: string;
    try {
        input = await readStdin();
    } catch {
        return 0;
    }
    if (action !== "get") return 0;
    const request = parseGitInput(input);
    if (request.get("protocol") !== "https" || (request.get("host") ?? "").toLowerCase() !== host) return 0;
    try {
        const [username, password, expiry] = await helperFields(id, [
            { field: "username" },
            { field: "password" },
            { field: "password_expiry_utc", optional: true }
        ]);
        const answer = gitAnswer(username as string, password as string, expiry);
        if (answer === null) {
            console.error(`bcup: entry ${id} has a line break in its username or password; git cannot take it`);
            return 0;
        }
        process.stdout.write(answer);
    } catch (err) {
        if (!(err instanceof HelperUnavailable)) throw err;
        console.error(err.message);
    }
    return 0;
}

/** bcup credential aws --id <id>: AWS credential_process output */
export async function credentialAws(_ctx: Context, _positionals: Array<string>, values: Values): Promise<number> {
    const id = typeof values.id === "string" ? values.id : "";
    if (!ENTRY_ID.test(id)) throw usageError("bcup credential aws needs --id <entry id> (bcup helper aws prints the line)");
    try {
        const [keyID, secret, sessionToken] = await helperFields(id, [
            { field: "username" },
            { field: "password" },
            { field: "AWS_SESSION_TOKEN", optional: true }
        ]);
        process.stdout.write(`${awsAnswer(keyID as string, secret as string, sessionToken, Date.now())}\n`);
        return 0;
    } catch (err) {
        if (!(err instanceof HelperUnavailable)) throw err;
        // AWS logs stderr: the message holds the entry id and no value (H1 to H5 rules)
        console.error(err.message);
        return 1;
    }
}

/**
 * docker-credential-bcup <get|store|erase|list>: docker's helper protocol. Errors go to
 * stdout with exit 1, as docker-credential-helpers does; DOCKER_NOT_FOUND means "no
 * credentials here" to docker. Registries come from helpers.json, never from the vault.
 */
export async function dockerCredential(action: string | undefined): Promise<number> {
    const fail = (message: string) => {
        process.stdout.write(`${message}\n`);
        return 1;
    };
    if (action === "list") {
        process.stdout.write("{}\n");
        return 0;
    }
    if (action === "store" || action === "erase") {
        await readStdin().catch(() => "");
        return fail("bcup keeps tokens in your vault: add them with bcup entry add, map the registry with bcup helper docker, and skip docker login/logout for it");
    }
    if (action !== "get") return fail("bcup: unknown action (get, store, erase or list)");
    let serverURL: string;
    try {
        serverURL = (await readStdin()).trim();
    } catch (err) {
        return fail((err as Error).message);
    }
    const registry = normaliseRegistry(serverURL);
    const entryID = registry === null ? undefined : (await readHelperMap()).docker[registry];
    if (entryID === undefined) return fail(DOCKER_NOT_FOUND);
    try {
        const [username, secret] = await helperFields(entryID, [{ field: "username" }, { field: "password" }]);
        process.stdout.write(`${JSON.stringify({ ServerURL: serverURL, Username: username, Secret: secret })}\n`);
        return 0;
    } catch (err) {
        if (!(err instanceof HelperUnavailable)) throw err;
        return fail(err.message);
    }
}

// ---- helpers.json: docker registry -> entry id --------------------------------

interface HelperMap {
    version: 1;
    docker: Record<string, string>;
}

const helperMapPath = () => path.join(getConfigDirectory(), HELPERS_FILE_NAME);

/** The map, or an empty one; entries that are not a registry and an id are dropped */
export async function readHelperMap(): Promise<HelperMap> {
    const map: HelperMap = { version: 1, docker: Object.create(null) };
    let parsed: unknown;
    try {
        parsed = JSON.parse(await readFile(helperMapPath(), "utf8"));
    } catch {
        return map;
    }
    const docker = (parsed as { docker?: unknown })?.docker;
    if (docker && typeof docker === "object") {
        for (const [registry, id] of Object.entries(docker)) {
            if (normaliseRegistry(registry) === registry && typeof id === "string" && ENTRY_ID.test(id)) map.docker[registry] = id;
        }
    }
    return map;
}

async function writeHelperMap(map: HelperMap) {
    await ensurePrivateConfigDirectory();
    const docker = Object.fromEntries(Object.entries(map.docker).sort(([a], [b]) => a.localeCompare(b)));
    await writePrivateFile(helperMapPath(), `${JSON.stringify({ version: 1, docker }, undefined, 2)}\n`);
}

// ---- bcup helper <tool>: map an entry and print the tool's config -------------

/** The fields each tool reads; names only are checked here, no value leaves the daemon */
const TOOL_FIELDS: Record<"docker" | "git" | "aws", Array<string>> = {
    docker: ["username", "password"],
    git: ["username", "password"],
    aws: ["username", "password"]
};

/** The entry's id, after checking it has every field the tool needs (names only) */
async function checkEntry(tool: keyof typeof TOOL_FIELDS, target: string | undefined, values: Values): Promise<string> {
    const ref = await entryRef(target !== undefined ? [target] : [], values, `helper ${tool}`);
    const fields = TOOL_FIELDS[tool];
    const reply = await call<ResolveEnvResponse>(DaemonCommand.ResolveEnv, {
        namesOnly: true,
        refs: fields.map(field => ({ ...ref, field, optional: true }))
    });
    const missing = fields.filter((_, index) => !reply.refs[index].present);
    // No title in the message: a shared vault's title could carry control characters
    if (missing.length > 0) throw new CliError(ErrorCode.NotFound, `The entry has no ${missing.join(" or ")}: ${tool} needs both`);
    const id = reply.refs[0].entry.id;
    if (!ENTRY_ID.test(id)) throw new CliError(ErrorCode.Error, "The entry's id cannot be printed safely");
    return id;
}

/** node and bcup by absolute path (H1); refused when a path would need quoting we avoid */
export function bcupCommand(forGit: boolean, nodePath = process.execPath, scriptPath = fileURLToPath(new URL("../index.js", import.meta.url))): string {
    const paths = [nodePath, scriptPath].map(item => (forGit && process.platform === "win32" ? item.replace(/\\/g, "/") : item));
    for (const item of paths) {
        const bad = forGit || process.platform !== "win32" ? /["'\\\x00-\x1f\x7f]/ : /["'\x00-\x1f\x7f]/;
        if (!path.isAbsolute(item) || bad.test(item)) {
            throw new CliError(ErrorCode.Error, `bcup cannot print a safe line for this install: ${item} has a quote, backslash or control character`);
        }
    }
    return forGit ? paths.map(item => `'${item}'`).join(" ") : paths.map(item => `"${item}"`).join(" ");
}

export async function helperDocker(ctx: Context, [registryArg, target]: Array<string>, values: Values) {
    // Strict here: the host only (docker itself may send Docker Hub with a path, /v1/)
    const bare = registryArg.replace(/^https:\/\//i, "").replace(/\/$/, "");
    const registry = bare.includes("/") ? null : normaliseRegistry(registryArg);
    if (registry === null) throw usageError("Name the registry by host, for example registry.example.com or docker.io");
    const map = await readHelperMap();
    if (values.remove === true) {
        if (target !== undefined || values.id !== undefined) throw usageError("--remove takes only the registry");
        const had = map.docker[registry] !== undefined;
        delete map.docker[registry];
        await writeHelperMap(map);
        output(ctx, { registry, removed: had }, () => console.log(had ? `${registry}: no longer served by bcup` : `${registry} was not mapped`));
        return;
    }
    const id = await checkEntry("docker", target, values);
    map.docker[registry] = id;
    await writeHelperMap(map);
    const snippet = JSON.stringify({ credHelpers: { [registry]: "bcup" } }, undefined, 2);
    output(ctx, { registry, entry: { id }, credHelpers: { [registry]: "bcup" } }, () => {
        console.log(snippet);
        console.error(`Mapped ${registry} to entry ${id}. Merge the credHelpers line above into ~/.docker/config.json.`);
        console.error("docker runs docker-credential-bcup from your PATH (npm installs it next to bcup). Skip docker login and logout for this registry: bcup does not store what docker hands it.");
    });
}

export async function helperGit(ctx: Context, [url, target]: Array<string>, values: Values) {
    const host = gitHostOf(url);
    const id = await checkEntry("git", target, values);
    const helper = `!${bcupCommand(true)} credential git --host ${host} --id ${id}`;
    // A .gitconfig section, not a shell command: nothing for the user's shell to parse
    const section = [`[credential "https://${host}"]`, "\thelper =", `\thelper = "${helper}"`].join("\n");
    output(ctx, { host, entry: { id }, gitconfig: section }, () => {
        console.log(section);
        console.error("Add the lines above to your ~/.gitconfig. The empty helper line drops the helpers set before it for this server, so git asks bcup only.");
        console.error("The line names this Node and this bcup by full path: run bcup helper git again after moving either.");
    });
}

export async function helperAws(ctx: Context, [profile, target]: Array<string>, values: Values) {
    if (!PROFILE.test(profile)) throw usageError("A profile name is letters, digits, _, . and -");
    const id = await checkEntry("aws", target, values);
    const section = [profile === "default" ? "[default]" : `[profile ${profile}]`, `credential_process = ${bcupCommand(false)} credential aws --id ${id}`].join("\n");
    output(ctx, { profile, entry: { id }, config: section }, () => {
        console.log(section);
        console.error("Add the lines above to ~/.aws/config. The entry's username is the access key id, its password the secret key, and an optional AWS_SESSION_TOKEN field the session token.");
        console.error("AWS asks again every 15 minutes, so locking your vault takes effect then. AWS_ACCESS_KEY_ID and the other AWS_* variables, when set, win over this line.");
    });
}

export async function helperList(ctx: Context) {
    const { docker } = await readHelperMap();
    const registries = Object.entries(docker).map(([registry, id]) => ({ registry, entry: { id } }));
    output(ctx, { docker: registries }, () => {
        if (registries.length === 0) console.log("No docker registries mapped (git and AWS lines live in their own config files)");
        for (const item of registries) console.log(`docker  ${item.registry}  ->  entry ${item.entry.id}`);
    });
}
