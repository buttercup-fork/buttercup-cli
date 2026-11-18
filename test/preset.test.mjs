// Presets (B-795, C-093, C-094, C-095): `bcup run --preset` and `bcup setup`.
//
// What B-795 promises:
// - A preset is data: the programs it is for (or any program), and for each environment
//   variable the entry field that fills it (password, username or a custom field),
//   required or optional. Optional keys: `clear` (more names of the same credential,
//   removed from the program's environment), `commands` (the only first arguments that
//   get the values), `note` (shown by setup). 17 presets ship with the cli; a user adds
//   more as <config folder>/presets/<name>.json with the same keys. A user preset with a
//   shipped name, an unknown key, or a bad name is an error naming the file.
// - Guards, mistakes not attacks (C-093): no preset may set PATH, PATHEXT, ComSpec,
//   NODE_OPTIONS, LD_* or DYLD_* (no --allow-var for presets), nor a variable that picks
//   where a credential goes (..._HOST, ..._URL, ..._URI, ..._ENDPOINT, ..._SERVER; F4).
// - bcup run --preset <name> (--entry <path> | --id <id>) -- <program> [args...]:
//   - the program must be one of the preset's (its base name; on Windows without regard
//     to case or the .exe/.cmd/.bat/.com ending), checked before the daemon is asked;
//   - only the preset's fields of that one entry are read, in the one resolve-env call;
//     a missing required field stops it (exit 3) before the program starts;
//   - every variable of the preset and every `clear` name is removed from the inherited
//     environment, so an optional field that is missing leaves nothing behind (F3);
//   - with `commands`, a first argument not in the list runs the program without the
//     values and without asking the daemon (F2);
//   - the values rank like --env, and a name set by both is an error (exit 5).
// - The daemon's resolve-env takes `optional: true` on a reference (a missing field gives
//   present: false instead of an error) and namesOnly for references (present flags, no
//   values: F5).
// - bcup setup <preset> (<entry> | --id <id>) [--shell bash|zsh|fish|powershell]
//   [--program <name>]: checks the entry has the preset's required fields (no value leaves
//   the daemon) and prints shellFunction()'s line on stdout, writing no file. The path is
//   printed as typed when safe, else the entry's id. A preset for any program needs
//   --program; another preset takes --program only from its own list. --json gives
//   { preset, shell, program, line, fields: { NAME: present } }.
// - bcup preset list: every preset, shipped and the user's, with names only.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, runCli, send, startDaemon, useTempHome, makeFixtureVault } from "./helpers.mjs";

const home = useTempHome();

const PASSWORD = "preset test password";
const WORK = path.join(home.home, "work.bcup");
const OTHER = path.join(home.home, "other.bcup");
const PRESETS = path.join(home.configDir, "presets");

const SECRETS = {
    github: "preset-secret-github-5Rk",
    awsKey: "AKIAPRESETSECRET0001",
    awsSecret: "preset-secret-aws-9Lm",
    awsSession: "preset-secret-session-3Qd",
    openai: "preset-secret-openai-7Vb",
    npm: "preset-secret-npm-2Hx",
    apiKey: "preset-secret-api-key-8Ty",
    hostile: "preset-secret-hostile-4Nc"
};

const isWindows = process.platform === "win32";

const cli = (args, options = {}) => runCli(args, { ...home.env, ...(options.env ?? {}) }, { cwd: home.home, ...options });

/** A program that prints its whole environment and its arguments as JSON */
const PRINT_ENV = path.join(home.home, "printenv.js");
const PRINT_CODE = "process.stdout.write(JSON.stringify({ env: process.env, args: process.argv.slice(2) }))";
writeFileSync(PRINT_ENV, PRINT_CODE);
/** `node publish` runs this file: a first argument that a `commands` list can allow */
writeFileSync(path.join(home.home, "publish"), PRINT_CODE);

function printed(result) {
    try {
        return JSON.parse(result.stdout);
    } catch {
        assert.fail(`program output is not JSON (exit ${result.code}): ${result.stdout}${result.stderr}`);
    }
}

function assertNoSecret(text, label) {
    for (const value of Object.values(SECRETS)) assert.ok(!text.includes(value), `${label} shows a secret value`);
}

/** Look a variable up as the program would: without regard to case on Windows */
function envOf(result, name) {
    const env = printed(result).env;
    const key = Object.keys(env).find((item) => (isWindows ? item.toUpperCase() === name.toUpperCase() : item === name));
    return key === undefined ? undefined : env[key];
}

let presetsModule;
let shellLineModule;
const presets = async () => (presetsModule ??= await import(pathToFileURL(path.join(ROOT, "dist", "cli", "presets.js")).href));
const shellLine = async () => (shellLineModule ??= await import(pathToFileURL(path.join(ROOT, "dist", "cli", "shellLine.js")).href));

function extend(vault) {
    const tokens = vault.createGroup("Tokens");
    const github = tokens.createEntry("GitHub").setProperty("password", SECRETS.github);
    tokens.createEntry("AWS").setProperty("username", SECRETS.awsKey).setProperty("password", SECRETS.awsSecret);
    tokens
        .createEntry("AWSSession")
        .setProperty("username", SECRETS.awsKey)
        .setProperty("password", SECRETS.awsSecret)
        .setProperty("AWS_SESSION_TOKEN", SECRETS.awsSession);
    tokens.createEntry("OpenAI").setProperty("password", SECRETS.openai);
    tokens.createEntry("NPM").setProperty("password", SECRETS.npm);
    tokens.createEntry("NoPassword").setProperty("username", "someone");
    vault.createGroup("Env").createEntry("App").setProperty("API_KEY", SECRETS.apiKey).setProperty("password", SECRETS.apiKey);
    const hostile = vault.createGroup("Tok'ens").createEntry("x’; touch canary; ‘y").setProperty("password", SECRETS.hostile);
    return { githubID: github.id, hostileID: hostile.id };
}

/** User presets for the tests: the shipped ones name programs a test cannot run */
const USER_PRESETS = {
    "t-gh": { programs: ["node"], variables: { GH_TOKEN: { field: "password" } }, clear: ["GITHUB_TOKEN"] },
    "t-aws": {
        programs: ["node"],
        variables: {
            AWS_ACCESS_KEY_ID: { field: "username" },
            AWS_SECRET_ACCESS_KEY: { field: "password" },
            AWS_SESSION_TOKEN: { field: "AWS_SESSION_TOKEN", optional: true }
        }
    },
    "t-npm": { programs: ["node"], variables: { NPM_TOKEN: { field: "password" } }, commands: ["publish"] },
    "t-clash": { programs: ["node"], variables: { API_KEY: { field: "password" } } }
};

describe("presets (B-795)", () => {
    let daemon;
    let workID;
    let otherID;
    let ids;

    before(async () => {
        ids = await makeFixtureVault(WORK, PASSWORD, extend);
        await makeFixtureVault(OTHER, PASSWORD);
        mkdirSync(PRESETS, { recursive: true });
        for (const [name, data] of Object.entries(USER_PRESETS)) writeFileSync(path.join(PRESETS, `${name}.json`), JSON.stringify(data));
        daemon = await startDaemon(home);
        for (const [name, file] of [["work", WORK], ["other", OTHER]]) {
            const reply = await send(home, "add-vault", { initialise: false, masterPassword: PASSWORD, name, path: file, type: "file" });
            assert.equal(reply.status, "ok", reply.error);
            if (name === "work") workID = reply.payload.sourceID;
            else otherID = reply.payload.sourceID;
        }
        const locked = await send(home, "lock-sources", { id: otherID });
        assert.equal(locked.status, "ok", locked.error);
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("help lists setup and preset list", async () => {
        const result = await cli(["help"]);
        assert.match(result.stdout, /^  setup /m);
        assert.match(result.stdout, /^  preset list/m);
    });

    // ------------------------------------------------------------ preset data

    describe("shipped presets", () => {
        const NAMES = [
            "anthropic", "aws", "cargo", "doctl", "flyctl", "gh", "gh-enterprise", "glab", "heroku",
            "huggingface", "netlify", "npm", "openai", "sentry-cli", "terraform", "twine", "wrangler"
        ];

        test("the 17 presets of C-094, each valid", async () => {
            const { BUILTIN_PRESETS, validatePreset } = await presets();
            assert.deepEqual(BUILTIN_PRESETS.map((item) => item.name).sort(), NAMES);
            for (const preset of BUILTIN_PRESETS) {
                const { name, ...data } = preset;
                assert.doesNotThrow(() => validatePreset(data, name), name);
            }
        });

        test("each sets the name its tool ranks first, from the documented fields", async () => {
            const { BUILTIN_PRESETS } = await presets();
            const by = Object.fromEntries(BUILTIN_PRESETS.map((item) => [item.name, item]));
            assert.deepEqual(by.gh.variables, { GH_TOKEN: { field: "password" } });
            assert.deepEqual(by.gh.programs, ["gh"]);
            assert.ok(by.gh.clear.includes("GITHUB_TOKEN"));
            assert.deepEqual(Object.keys(by["gh-enterprise"].variables), ["GH_ENTERPRISE_TOKEN"]);
            assert.deepEqual(by.aws.variables.AWS_ACCESS_KEY_ID, { field: "username" });
            assert.deepEqual(by.aws.variables.AWS_SECRET_ACCESS_KEY, { field: "password" });
            assert.equal(by.aws.variables.AWS_SESSION_TOKEN.optional, true);
            assert.ok(by.flyctl.variables.FLY_ACCESS_TOKEN, "FLY_ACCESS_TOKEN beats FLY_API_TOKEN");
            assert.ok(by.flyctl.clear.includes("FLY_API_TOKEN"));
            assert.ok(by.terraform.variables.TF_TOKEN_app_terraform_io);
            assert.ok(by.glab.variables.GITLAB_TOKEN);
            assert.equal(by.glab.variables.GITLAB_HOST, undefined, "a host never comes from an entry (F4)");
            for (const name of ["openai", "anthropic", "huggingface"]) assert.equal(by[name].programs, null, `${name} is for any program`);
        });

        test("publish tokens reach only publishing commands (F2)", async () => {
            const { BUILTIN_PRESETS } = await presets();
            const by = Object.fromEntries(BUILTIN_PRESETS.map((item) => [item.name, item]));
            assert.ok(by.npm.commands.includes("publish"));
            assert.ok(!by.npm.commands.includes("install") && !by.npm.commands.includes("ci") && !by.npm.commands.includes("run"));
            assert.ok(by.cargo.commands.includes("publish") && !by.cargo.commands.includes("build"));
            assert.deepEqual(by.twine.commands, ["upload"]);
            assert.match(by.npm.note, /_authToken=\$\{NPM_TOKEN\}/);
        });
    });

    describe("validatePreset refuses", () => {
        const good = { programs: ["tool"], variables: { TOOL_TOKEN: { field: "password" } } };
        const refuses = async (data, name = "x", label = JSON.stringify(data)) => {
            const { validatePreset } = await presets();
            assert.throws(() => validatePreset(data, name), (err) => err.code === "usage", label);
        };

        test("loader variables, in any case (no --allow-var for presets)", async () => {
            for (const name of ["PATH", "Path", "PATHEXT", "ComSpec", "NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES"]) {
                await refuses({ ...good, variables: { [name]: { field: "password" } } }, "x", name);
                await refuses({ ...good, clear: [name] }, "x", `clear ${name}`);
            }
        });

        test("variables that choose where a credential goes (F4)", async () => {
            for (const name of ["GH_HOST", "GITLAB_HOST", "TWINE_REPOSITORY_URL", "SERVICE_ENDPOINT", "API_URI", "VAULT_SERVER", "HOST", "URL"]) {
                await refuses({ ...good, variables: { [name]: { field: "username" } } }, "x", name);
            }
        });

        test("bad names, unknown keys and empty or wrong shapes", async () => {
            await refuses(good, "bad name");
            await refuses(good, "-x");
            await refuses({ ...good, extra: true });
            await refuses({ ...good, programs: ["bad name"] });
            await refuses({ ...good, programs: [] });
            await refuses({ ...good, programs: "tool" });
            await refuses({ ...good, variables: {} });
            await refuses({ ...good, variables: { "BAD-NAME": { field: "password" } } });
            await refuses({ ...good, variables: { TOOL_TOKEN: { field: "" } } });
            await refuses({ ...good, variables: { TOOL_TOKEN: { field: "password", optional: "yes" } } });
            await refuses({ ...good, variables: { TOOL_TOKEN: { field: "password", other: 1 } } });
            await refuses({ ...good, commands: [] });
            await refuses({ ...good, commands: ["publish now"] });
            await refuses({ ...good, clear: ["BAD-NAME"] });
            await refuses({ ...good, note: 3 });
        });

        test("accepts a minimal preset and one for any program", async () => {
            const { validatePreset } = await presets();
            assert.equal(validatePreset(good, "tool").name, "tool");
            assert.equal(validatePreset({ ...good, programs: null }, "any").programs, null);
        });
    });

    describe("user presets", () => {
        test("one with a shipped name is an error naming the file", async () => {
            const file = path.join(PRESETS, "gh.json");
            writeFileSync(file, JSON.stringify({ programs: ["node"], variables: { GH_TOKEN: { field: "password" } } }));
            try {
                const result = await cli(["preset", "list"]);
                assert.equal(result.code, 2, result.stderr);
                assert.match(result.stderr, /gh\.json/);
            } finally {
                (await import("node:fs")).rmSync(file);
            }
        });

        test("a broken file is an error naming the file", async () => {
            const file = path.join(PRESETS, "broken.json");
            writeFileSync(file, "{ not json");
            try {
                const result = await cli(["run", "--preset", "t-gh", "--entry", "work/Tokens/GitHub", "--", "node", PRINT_ENV]);
                assert.equal(result.code, 2, result.stderr);
                assert.match(result.stderr, /broken\.json/);
                assert.equal(result.stdout, "", "the program did not start");
            } finally {
                (await import("node:fs")).rmSync(file);
            }
        });
    });

    // ------------------------------------------------------------ the daemon

    describe("daemon: resolve-env with optional references and namesOnly", () => {
        test("a missing optional field gives present: false, not an error", async () => {
            const reply = await send(home, "resolve-env", {
                refs: [
                    { id: workID, path: ["Tokens", "AWS"], field: "password" },
                    { id: workID, path: ["Tokens", "AWS"], field: "AWS_SESSION_TOKEN", optional: true }
                ]
            });
            assert.equal(reply.status, "ok", reply.error);
            assert.equal(reply.payload.refs[0].value, SECRETS.awsSecret);
            assert.equal(reply.payload.refs[0].present, true);
            assert.equal(reply.payload.refs[1].present, false);
            assert.equal(reply.payload.refs[1].value, undefined);
        });

        test("a missing required field is still not_found, with nothing returned", async () => {
            const reply = await send(home, "resolve-env", {
                refs: [
                    { id: workID, path: ["Tokens", "AWS"], field: "password" },
                    { id: workID, path: ["Tokens", "AWS"], field: "AWS_SESSION_TOKEN" }
                ]
            });
            assert.equal(reply.code, "not_found");
            assert.equal(reply.payload, undefined);
            assertNoSecret(JSON.stringify(reply), "the error");
        });

        test("namesOnly answers present flags and no value at all (F5)", async () => {
            const reply = await send(home, "resolve-env", {
                namesOnly: true,
                refs: [
                    { id: workID, path: ["Tokens", "AWSSession"], field: "username" },
                    { id: workID, path: ["Tokens", "AWSSession"], field: "password" },
                    { id: workID, path: ["Tokens", "AWSSession"], field: "AWS_SESSION_TOKEN", optional: true },
                    { id: workID, path: ["Tokens", "AWS"], field: "AWS_SESSION_TOKEN", optional: true }
                ]
            });
            assert.equal(reply.status, "ok", reply.error);
            assert.deepEqual(reply.payload.refs.map((item) => item.present), [true, true, true, false]);
            for (const item of reply.payload.refs) assert.equal(item.value, undefined);
            assertNoSecret(JSON.stringify(reply), "a namesOnly reply");
        });

        test("optional must be a boolean", async () => {
            const reply = await send(home, "resolve-env", { refs: [{ id: workID, path: ["Tokens", "AWS"], field: "password", optional: "yes" }] });
            assert.equal(reply.code, "usage");
        });
    });

    // ------------------------------------------------------------ bcup run --preset

    describe("bcup run --preset", () => {
        test("sets the preset's variables from the entry, and removes the clear names", async () => {
            const result = await cli(["run", "--preset", "t-gh", "--entry", "work/Tokens/GitHub", "--", "node", PRINT_ENV], {
                env: { GITHUB_TOKEN: "inherited-github-token" }
            });
            assert.equal(result.code, 0, result.stderr);
            assert.equal(envOf(result, "GH_TOKEN"), SECRETS.github);
            assert.equal(envOf(result, "GITHUB_TOKEN"), undefined);
            assert.equal(result.stderr, "");
        });

        test("--id names the entry", async () => {
            const result = await cli(["run", "--preset", "t-gh", "--id", ids.githubID, "--", "node", PRINT_ENV]);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(envOf(result, "GH_TOKEN"), SECRETS.github);
        });

        test("a missing optional field leaves no inherited value of that name (F3)", async () => {
            const env = { AWS_SESSION_TOKEN: "stale-session-of-another-account" };
            const without = await cli(["run", "--preset", "t-aws", "--entry", "work/Tokens/AWS", "--", "node", PRINT_ENV], { env });
            assert.equal(without.code, 0, without.stderr);
            assert.equal(envOf(without, "AWS_ACCESS_KEY_ID"), SECRETS.awsKey);
            assert.equal(envOf(without, "AWS_SECRET_ACCESS_KEY"), SECRETS.awsSecret);
            assert.equal(envOf(without, "AWS_SESSION_TOKEN"), undefined);
            const withSession = await cli(["run", "--preset", "t-aws", "--entry", "work/Tokens/AWSSession", "--", "node", PRINT_ENV], { env });
            assert.equal(envOf(withSession, "AWS_SESSION_TOKEN"), SECRETS.awsSession);
        });

        test("a missing required field: exit 3, naming the field, and the program never starts", async () => {
            const result = await cli(["run", "--preset", "t-gh", "--entry", "work/Tokens/NoPassword", "--", "node", PRINT_ENV]);
            assert.equal(result.code, 3, result.stderr);
            assert.match(result.stderr, /password/);
            assert.equal(result.stdout, "");
        });

        test("another program than the preset's: exit 2, before the daemon is asked", async () => {
            // The entry is in a locked vault: a daemon request would answer exit 4
            const result = await cli(["run", "--preset", "gh", "--entry", "other/Email/GitHub", "--", "node", PRINT_ENV]);
            assert.equal(result.code, 2, result.stderr);
            assert.match(result.stderr, /\bgh\b/);
            assert.equal(result.stdout, "");
        });

        test("the program is matched by its base name (a full path to node is node)", async () => {
            const result = await cli(["run", "--preset", "t-gh", "--entry", "work/Tokens/GitHub", "--", process.execPath, PRINT_ENV]);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(envOf(result, "GH_TOKEN"), SECRETS.github);
        });

        test("a preset for any program runs any program", async () => {
            const result = await cli(["run", "--preset", "openai", "--entry", "work/Tokens/OpenAI", "--", "node", PRINT_ENV]);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(envOf(result, "OPENAI_API_KEY"), SECRETS.openai);
        });

        test("commands: a first argument not in the list gets no values and the daemon is not asked (F2)", async () => {
            // other is locked, so asking the daemon would fail with exit 4
            const result = await cli(["run", "--preset", "t-npm", "--entry", "other/Email/GitHub", "--", "node", PRINT_ENV], {
                env: { NPM_TOKEN: "inherited-npm-token" }
            });
            assert.equal(result.code, 0, result.stderr);
            assert.equal(envOf(result, "NPM_TOKEN"), undefined, "neither the entry's nor the inherited token");
        });

        test("commands: a listed first argument gets the values", async () => {
            const allowed = await cli(["run", "--preset", "t-npm", "--entry", "work/Tokens/NPM", "--", "node", "publish"]);
            assert.equal(allowed.code, 0, allowed.stderr);
            assert.equal(envOf(allowed, "NPM_TOKEN"), SECRETS.npm);
            const locked = await cli(["run", "--preset", "t-npm", "--entry", "other/Email/GitHub", "--", "node", "publish"]);
            assert.equal(locked.code, 4, "a listed command does ask the daemon");
        });

        test("a name set by the preset and by --env: exit 5", async () => {
            const result = await cli(["run", "--preset", "t-clash", "--entry", "work/Tokens/GitHub", "--env", "work/Env/App", "--", "node", PRINT_ENV]);
            assert.equal(result.code, 5, result.stderr);
            assert.match(result.stderr, /API_KEY/);
            assertNoSecret(result.stderr, "the error");
            assert.equal(result.stdout, "");
        });

        test("an unknown preset: exit 3", async () => {
            const result = await cli(["run", "--preset", "nope", "--entry", "work/Tokens/GitHub", "--", "node", PRINT_ENV]);
            assert.equal(result.code, 3, result.stderr);
            assert.equal(result.stdout, "");
        });

        test("--preset needs one entry, and --entry and --id need --preset", async () => {
            for (const args of [
                ["--preset", "t-gh"],
                ["--preset", "t-gh", "--entry", "work/Tokens/GitHub", "--id", ids.githubID],
                ["--entry", "work/Tokens/GitHub"],
                ["--id", ids.githubID]
            ]) {
                const result = await cli(["run", ...args, "--", "node", PRINT_ENV]);
                assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
                assert.equal(result.stdout, "");
            }
        });
    });

    // ------------------------------------------------------------ bcup setup

    describe("bcup setup", () => {
        test("prints shellFunction's line for the path as typed, and nothing secret", async () => {
            const { shellFunction } = await shellLine();
            for (const shell of ["bash", "zsh", "fish", "powershell"]) {
                const result = await cli(["setup", "gh", "work/Tokens/GitHub", "--shell", shell]);
                assert.equal(result.code, 0, result.stderr);
                const expected = shellFunction({ shell, preset: "gh", program: "gh", entry: { path: "work/Tokens/GitHub", id: ids.githubID } });
                assert.equal(result.stdout.trim(), expected);
                assertNoSecret(result.stdout + result.stderr, `setup --shell ${shell}`);
            }
        });

        test("a path with characters that are not safe is printed as the entry's id (F1)", async () => {
            const typed = "work/Tok'ens/x’; touch canary; ‘y";
            const result = await cli(["setup", "t-gh", typed, "--shell", "powershell"]);
            assert.equal(result.code, 0, result.stderr);
            assert.ok(result.stdout.includes(`--id ${ids.hostileID}`) || result.stdout.includes(`--id '${ids.hostileID}'`), result.stdout);
            assert.ok(!result.stdout.includes("canary"), result.stdout);
            assert.ok(!result.stdout.includes("Tok'ens"), result.stdout);
        });

        test("--id names the entry", async () => {
            const result = await cli(["setup", "gh", "--id", ids.githubID, "--shell", "bash"]);
            assert.equal(result.code, 0, result.stderr);
            assert.match(result.stdout, new RegExp(`--id '?${ids.githubID}'?`));
        });

        test("a missing required field: exit 3, naming it, and no line", async () => {
            const result = await cli(["setup", "gh", "work/Tokens/NoPassword", "--shell", "bash"]);
            assert.equal(result.code, 3, result.stderr);
            assert.match(result.stderr, /password/);
            assert.equal(result.stdout, "");
        });

        test("a locked vault: exit 4", async () => {
            const result = await cli(["setup", "gh", "other/Email/GitHub", "--shell", "bash"]);
            assert.equal(result.code, 4, result.stderr);
        });

        test("a preset for any program needs --program; another takes only its own programs", async () => {
            const none = await cli(["setup", "openai", "work/Tokens/OpenAI", "--shell", "bash"]);
            assert.equal(none.code, 2, none.stderr);
            assert.match(none.stderr, /--program/);
            const python = await cli(["setup", "openai", "work/Tokens/OpenAI", "--shell", "bash", "--program", "python"]);
            assert.equal(python.code, 0, python.stderr);
            assert.match(python.stdout, /^function python /);
            const wrong = await cli(["setup", "gh", "work/Tokens/GitHub", "--shell", "bash", "--program", "node"]);
            assert.equal(wrong.code, 2, wrong.stderr);
            const fly = await cli(["setup", "flyctl", "work/Tokens/GitHub", "--shell", "bash", "--program", "fly"]);
            assert.equal(fly.code, 0, fly.stderr);
            assert.match(fly.stdout, /^function fly /);
        });

        test("an unknown shell, preset or a missing entry: usage or not found", async () => {
            assert.equal((await cli(["setup", "gh", "work/Tokens/GitHub", "--shell", "cmd"])).code, 2);
            assert.equal((await cli(["setup", "nope", "work/Tokens/GitHub", "--shell", "bash"])).code, 3);
            assert.equal((await cli(["setup", "gh", "--shell", "bash"])).code, 2);
            assert.equal((await cli(["setup", "gh", "work/Tokens/Nope", "--shell", "bash"])).code, 3);
        });

        test("--json: preset, shell, program, line and present flags, no value", async () => {
            const result = await cli(["setup", "t-aws", "work/Tokens/AWS", "--shell", "fish", "--json"]);
            assert.equal(result.code, 0, result.stderr);
            const json = JSON.parse(result.stdout);
            assert.equal(json.version, 1);
            assert.equal(json.preset, "t-aws");
            assert.equal(json.shell, "fish");
            assert.equal(json.program, "node");
            assert.match(json.line, /^function node; /);
            assert.deepEqual(json.fields, { AWS_ACCESS_KEY_ID: true, AWS_SECRET_ACCESS_KEY: true, AWS_SESSION_TOKEN: false });
            assertNoSecret(result.stdout, "setup --json");
        });

        test("--allow-batch goes onto the printed line (npm on Windows), and only when asked", async () => {
            const { shellFunction } = await shellLine();
            const asked = await cli(["setup", "npm", "work/Tokens/NPM", "--shell", "powershell", "--allow-batch"]);
            assert.equal(asked.code, 0, asked.stderr);
            const expected = shellFunction({ shell: "powershell", preset: "npm", program: "npm", entry: { path: "work/Tokens/NPM", id: "00000000-0000-4000-8000-000000000000" }, allowBatch: true });
            assert.equal(asked.stdout.trim(), expected);
            const plain = await cli(["setup", "npm", "work/Tokens/NPM", "--shell", "powershell"]);
            assert.doesNotMatch(plain.stdout, /--allow-batch/);
        });

        test("writes no file", async () => {
            const before = readdirSync(home.home).sort();
            const result = await cli(["setup", "gh", "work/Tokens/GitHub", "--shell", "bash"]);
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(readdirSync(home.home).sort(), before);
        });
    });

    // ------------------------------------------------------------ bcup preset list

    describe("bcup preset list", () => {
        test("shipped and user presets, with variable names only", async () => {
            const result = await cli(["preset", "list", "--json"]);
            assert.equal(result.code, 0, result.stderr);
            const json = JSON.parse(result.stdout);
            const by = Object.fromEntries(json.presets.map((item) => [item.name, item]));
            assert.equal(by.gh.source, "builtin");
            assert.deepEqual(by.gh.variables, ["GH_TOKEN"]);
            assert.equal(by["t-gh"].source, "user");
            assert.deepEqual(by["t-gh"].programs, ["node"]);
            assert.equal(by.openai.programs, null);
            const text = await cli(["preset", "list"]);
            assert.equal(text.code, 0, text.stderr);
            assert.match(text.stdout, /^gh\b/m);
            assert.match(text.stdout, /^t-gh\b/m);
        });
    });
});
