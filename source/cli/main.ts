import { ParseArgsConfig, parseArgs } from "node:util";
import boxen from "boxen";
import chalk from "chalk";
import { CliError, usageError } from "./errors.js";
import * as commands from "./commands.js";
import { Context, Values } from "./commands.js";
import * as edit from "./edit.js";
import * as transfer from "./transfer.js";
import * as ssh from "./ssh.js";
import { runCommand } from "./run.js";
import { injectCommand } from "./inject.js";
import * as env from "./env.js";
import * as setup from "./setup.js";
import * as helpers from "./helpers.js";
import { getPackageInfo } from "../library/package.js";
import { ErrorCode, IMPORT_FORMATS } from "../types.js";

type Options = NonNullable<ParseArgsConfig["options"]>;

interface Command {
    options: Options;
    /** Fewest and most positional arguments */
    positionals: [number, number];
    /**
     * Everything after the first `--` is the positionals, untouched (bcup run's program
     * and its arguments); the options before it are parsed as usual
     */
    passThrough?: boolean;
    /** Resolves nothing (exit 0) or the exit code */
    run: (ctx: Context, positionals: Array<string>, values: Values) => Promise<void | number>;
}

const GLOBAL_OPTIONS: Options = {
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
    verbose: { type: "boolean" },
    version: { type: "boolean", short: "v" }
};

const PASSWORD_STDIN: Options = { "password-stdin": { type: "boolean" } };

const ID = { type: "string" } as const;

const ENTRY: Options = { field: { type: "string" }, id: ID };

const GENERATE: Options = { generate: { type: "boolean" }, length: { type: "string" }, "no-symbols": { type: "boolean" } };

const PERMANENT: Options = { permanent: { type: "boolean" }, yes: { type: "boolean" } };

const COMMANDS: Record<string, Command> = {
    status: { options: {}, positionals: [0, 0], run: ctx => commands.status(ctx) },
    list: { options: {}, positionals: [0, 1], run: commands.list },
    get: { options: ENTRY, positionals: [0, 1], run: commands.get },
    copy: { options: { ...ENTRY, "clear-after": { type: "string" } }, positionals: [0, 1], run: commands.copy },
    otp: { options: ENTRY, positionals: [0, 1], run: commands.otp },
    search: { options: {}, positionals: [1, Infinity], run: (ctx, terms) => commands.search(ctx, terms) },
    generate: {
        options: { length: { type: "string" }, "no-symbols": { type: "boolean" } },
        positionals: [0, 0],
        run: commands.generate
    },
    unlock: { options: PASSWORD_STDIN, positionals: [0, 1], run: commands.unlock },
    lock: { options: { all: { type: "boolean" } }, positionals: [0, 1], run: commands.lock },
    "vault add": {
        options: {
            ...PASSWORD_STDIN,
            create: { type: "boolean" },
            name: { type: "string" },
            username: { type: "string" },
            "allow-http": { type: "boolean" }
        },
        positionals: [1, 1],
        run: commands.vaultAdd
    },
    "vault list": { options: {}, positionals: [0, 0], run: ctx => commands.vaultList(ctx) },
    "vault remove": { options: {}, positionals: [1, 1], run: commands.vaultRemove },
    "entry add": {
        options: { ...PASSWORD_STDIN, ...GENERATE, username: { type: "string" }, url: { type: "string" } },
        positionals: [1, 1],
        run: edit.entryAdd
    },
    "entry edit": {
        options: { id: ID, title: { type: "string" }, username: { type: "string" }, url: { type: "string" } },
        positionals: [0, 1],
        run: edit.entryEdit
    },
    "entry set": { options: { id: ID, stdin: { type: "boolean" }, ...GENERATE }, positionals: [1, 2], run: edit.entrySet },
    "entry unset": { options: { id: ID }, positionals: [1, 2], run: edit.entryUnset },
    "entry move": { options: { id: ID }, positionals: [1, 2], run: edit.entryMove },
    "entry delete": { options: { id: ID, ...PERMANENT }, positionals: [0, 1], run: edit.entryDelete },
    "group add": { options: {}, positionals: [1, 1], run: edit.groupAdd },
    "group rename": { options: { id: ID }, positionals: [1, 2], run: edit.groupRename },
    "group move": { options: { id: ID }, positionals: [1, 2], run: edit.groupMove },
    "group delete": { options: { id: ID, ...PERMANENT }, positionals: [0, 1], run: edit.groupDelete },
    export: {
        options: { output: { type: "string" }, force: { type: "boolean" } },
        positionals: [0, 1],
        run: transfer.exportCommand
    },
    import: {
        options: { input: { type: "string" }, format: { type: "string" }, group: { type: "string" } },
        positionals: [0, 1],
        run: transfer.importCommand
    },
    "ssh add": {
        options: { id: ID, lifetime: { type: "string" }, confirm: { type: "boolean" } },
        positionals: [0, 1],
        run: ssh.sshAdd
    },
    run: {
        options: {
            env: { type: "string", multiple: true },
            "env-file": { type: "string", multiple: true },
            "allow-batch": { type: "boolean" },
            "allow-var": { type: "string", multiple: true },
            preset: { type: "string" },
            entry: { type: "string" },
            id: ID
        },
        positionals: [0, 0],
        passThrough: true,
        run: (ctx, program, values) => runCommand(ctx, program, values)
    },
    inject: {
        options: {
            input: { type: "string", short: "i" },
            output: { type: "string", short: "o" },
            force: { type: "boolean" }
        },
        positionals: [0, 0],
        run: injectCommand
    },
    "env import": {
        options: { id: ID, input: { type: "string", short: "i" }, create: { type: "boolean" }, replace: { type: "boolean" } },
        positionals: [0, 1],
        run: env.envImport
    },
    "env show": { options: { id: ID, reveal: { type: "boolean" } }, positionals: [0, 1], run: env.envShow },
    setup: {
        options: { id: ID, shell: { type: "string" }, program: { type: "string" }, "allow-batch": { type: "boolean" } },
        positionals: [1, 2],
        run: setup.setup
    },
    "preset list": { options: {}, positionals: [0, 0], run: ctx => setup.presetList(ctx) },
    "helper docker": { options: { id: ID, remove: { type: "boolean" } }, positionals: [1, 2], run: helpers.helperDocker },
    "helper git": { options: { id: ID }, positionals: [1, 2], run: helpers.helperGit },
    "helper aws": { options: { id: ID }, positionals: [1, 2], run: helpers.helperAws },
    "helper list": { options: {}, positionals: [0, 0], run: ctx => helpers.helperList(ctx) },
    // Run by git and AWS through the lines bcup helper prints, not by people
    "credential git": { options: { id: ID, host: { type: "string" } }, positionals: [0, 1], run: helpers.credentialGit },
    "credential aws": { options: { id: ID }, positionals: [0, 0], run: helpers.credentialAws },
    "daemon stop": { options: {}, positionals: [0, 0], run: ctx => commands.daemonStop(ctx) },
    help: { options: {}, positionals: [0, Infinity], run: async () => console.log(usage()) }
};

/** Every command name (the scripting test checks each one gives JSON) */
export const COMMAND_NAMES = Object.keys(COMMANDS);

/** Commands with a second word */
const GROUPS = new Set(["vault", "daemon", "entry", "group", "ssh", "env", "preset", "helper", "credential"]);

export function usage(): string {
    return [
        "Usage: bcup <command> [options]",
        "",
        "Buttercup vaults on the command line. A background daemon that only you can reach",
        "keeps vaults open, and stops after a while without use (10 minutes by default).",
        "",
        "Commands:",
        "  status                      The daemon and your vaults",
        "  list [vault/group/...]      Groups and entries, without secrets",
        "  get <entry>                 Print one field (--field: password by default)",
        "  copy <entry>                Copy one field; cleared after 30 s (--clear-after)",
        "  otp <entry>                 Print the current one-time code",
        "  search <term...>            Find entries by title, username or URL",
        "  generate                    A new password (--length 8 to 1024, --no-symbols)",
        "  unlock [vault]              Unlock a vault",
        "  lock [vault] | --all        Lock a vault, or every vault",
        "  vault add <file|url>        Add a vault file, or one on a WebDAV server by its",
        "                              https:// URL (--create makes a new one; --name;",
        "                              --username to sign in; --allow-http: plain http to",
        "                              another computer)",
        "  vault list                  List your vaults",
        "  vault remove <vault>        Forget a vault (the file stays)",
        "  entry add <entry>           New login (--username, --url; password: --password-stdin,",
        "                              --generate, or asked)",
        "  entry edit <entry>          Change --title, --username or --url",
        "  entry set <entry> <field>   Set any field (--stdin, --generate, or asked)",
        "  entry unset <entry> <field> Remove a field",
        "  entry move <entry> <group>  Move to another group in the same vault",
        "  entry delete <entry>        Move to Trash (--permanent --yes: for good)",
        "  group add <group>           New group (Vault/Parent/.../Title)",
        "  group rename <group> <title>",
        "                              Rename a group",
        "  group move <group> <to>     Move into another group, or to the vault (to: Vault)",
        "  group delete <group>        Move to Trash with its contents (--permanent --yes)",
        "  export [vault] --output <file>",
        "                              Buttercup CSV, every password in plain text: a new",
        "                              file only you can read (--force replaces one)",
        "  import [vault] --input <file> --format <name>",
        "                              Into a new group (--group). Formats: " + IMPORT_FORMATS.slice(0, 4).join(", ") + ",",
        "                              " + IMPORT_FORMATS.slice(4).join(", "),
        "  ssh add <entry>             An SSH key entry into ssh-agent for an hour",
        "                              (--lifetime seconds, at most a day; --confirm: ask",
        "                              before each use)",
        "  run [options] -- <program> [args...]",
        "                              Start a program with vault secrets as environment",
        "                              variables: --env <entry> (its custom fields),",
        "                              --env-file <file> (NAME=value, bcup://Vault/Group/",
        "                              Entry/field looked up), --allow-var <NAME> (PATH,",
        "                              NODE_OPTIONS and other loader variables from an",
        "                              entry), --allow-batch (Windows .cmd/.bat, npm),",
        "                              --preset <name> --entry <entry> (a tool's token",
        "                              from the entry, see preset list; or --id <id>)",
        "  inject -i <template> -o <file>",
        "                              Fill {{ bcup://Vault/Group/Entry/field }} placeholders:",
        "                              a new file only you can read (--force replaces one),",
        "                              or -o - to print it for a pipe",
        "  env import <entry> --input <.env>",
        "                              A .env file into the entry's custom fields, for",
        "                              bcup run --env (--create: a new entry; --replace:",
        "                              change values it has). Delete the file after",
        "  env show <entry>            The entry's variable names (--reveal: NAME=value lines)",
        "  setup <preset> <entry>      Print a shell function that runs the preset's program",
        "                              with the entry's token, for your shell's startup file",
        "                              (--shell bash, zsh, fish or powershell; --program;",
        "                              --allow-batch for a .cmd program such as npm)",
        "  preset list                 The presets: gh, aws, npm and more, and your own",
        "                              (<config folder>/presets/<name>.json)",
        "  helper docker <registry> <entry>",
        "                              docker gets the entry's username and password for",
        "                              that registry (--remove to stop); prints credHelpers",
        "  helper git <https://host> <entry>",
        "                              Print a ~/.gitconfig section: git asks bcup for that",
        "                              server's username and password",
        "  helper aws <profile> <entry>",
        "                              Print a ~/.aws/config profile with credential_process",
        "                              (username = access key id, password = secret key)",
        "  helper list                 The docker registries bcup serves",
        "  credential git | aws        Run by git and AWS through those lines",
        "  daemon stop                 Stop the daemon",
        "  help                        This text",
        "",
        "Options:",
        "  --json                      Machine-readable output: { \"version\": 1, ... } (not help)",
        "  --password-stdin            Read the master password from stdin (never pass it as an argument);",
        "                              with a WebDAV --username, the WebDAV password on the second line",
        "  --field <name>              password, username, url, notes, or another field's name",
        "  --id <id>                   Name an entry or group by its id instead of its path",
        "  -h, --help                  This text",
        "  -v, --version               The version",
        "  --verbose                   Error details",
        "",
        "An entry is Vault/Group/.../Title. The vault part of a path can be left out when",
        "you have one vault.",
        "Exit codes: 0 ok, 1 error, 2 usage, 3 not found, 4 locked, 5 ambiguous."
    ].join("\n");
}

function parse(args: Array<string>, options: Options) {
    try {
        return parseArgs({ args, options: { ...GLOBAL_OPTIONS, ...options }, allowPositionals: true, strict: true });
    } catch (err) {
        throw usageError((err as Error).message);
    }
}

/** A pass-through command (bcup run) with no -- before its program */
function missingDashes(name: string) {
    const hint =
        process.platform === "win32"
            ? `\nIn PowerShell, write '--' in quotes: PowerShell drops a bare -- when it calls bcup.ps1.`
            : "";
    return usageError(`bcup ${name} needs -- before the program: bcup ${name} [options] -- <program> [args...]${hint}`);
}

async function welcome(ctx: Context) {
    console.log("");
    console.log(boxen(chalk.bold.green(" Buttercup "), { padding: 0, borderStyle: "singleDouble" }));
    console.log("");
    await commands.status(ctx);
    console.log("");
    console.log(`Run ${chalk.bold("bcup help")} to see the commands.`);
}

/** bcup's own arguments: a command's `--` and what follows belong to the program it runs */
const ownArgs = (args: Array<string>) => (args.includes("--") ? args.slice(0, args.indexOf("--")) : args);

async function run(args: Array<string>, ctx: Context): Promise<void | number> {
    const first = args.findIndex(arg => !arg.startsWith("-"));
    if (first === -1) {
        const { values } = parse(args, {});
        ctx.json = values.json === true;
        if (values.version) {
            // `version` in JSON is the format's version, so the cli's own is `cli`
            const { version } = getPackageInfo();
            return commands.output(ctx, { cli: version }, () => console.log(version));
        }
        if (values.help) return console.log(usage());
        if (ctx.json) return commands.status(ctx);
        return welcome(ctx);
    }
    let name = args[first];
    let rest = [...args.slice(0, first), ...args.slice(first + 1)];
    if (GROUPS.has(name)) {
        const second = rest.findIndex((arg, index) => index >= first && !arg.startsWith("-"));
        if (second !== -1) {
            name = `${name} ${rest[second]}`;
            rest = [...rest.slice(0, second), ...rest.slice(second + 1)];
        }
    }
    const command = COMMANDS[name];
    if (!command) throw usageError(`Unknown command: ${name}`, true);
    let passed: Array<string> | null = null;
    if (command.passThrough) {
        const end = rest.indexOf("--");
        if (end !== -1) {
            passed = rest.slice(end + 1);
            rest = rest.slice(0, end);
        } else {
            // No -- at all, so the program's own words reach this parser. Say what is
            // missing rather than "wrong number of arguments" or "unknown option"
            // (PowerShell drops a bare -- when it calls npm's bcup.ps1, B-806)
            let help = false;
            try {
                const parsed = parse(rest, command.options);
                ctx.json = parsed.values.json === true;
                help = parsed.values.help === true;
            } catch {
                // The program's options: the same answer
            }
            if (help) return console.log(usage());
            throw missingDashes(name);
        }
    }
    const { values, positionals } = parse(rest, command.options);
    ctx.json = values.json === true;
    if (values.help) return console.log(usage());
    const [min, max] = command.positionals;
    if (positionals.length < min || positionals.length > max) {
        throw usageError(`Wrong number of arguments for bcup ${name} (see bcup help)`);
    }
    if (command.passThrough) return command.run(ctx, passed as Array<string>, values as Values);
    return command.run(ctx, positionals, values as Values);
}

/** Runs the cli; resolves the exit code */
export async function main(args: Array<string>): Promise<number> {
    const ctx: Context = { json: ownArgs(args).includes("--json") };
    try {
        const code = await run(args, ctx);
        return typeof code === "number" ? code : 0;
    } catch (err) {
        const error = err instanceof CliError ? err : new CliError(ErrorCode.Error, (err as Error).message);
        if (ctx.json) {
            console.log(JSON.stringify({ version: 1, error: { code: error.code, message: error.message } }, undefined, 2));
        } else {
            console.error(`bcup: ${error.message}`);
            if (error.showUsage) console.error(`\n${usage()}`);
            if (ownArgs(args).includes("--verbose") && !(err instanceof CliError)) console.error((err as Error).stack);
        }
        return error.exitCode;
    }
}
