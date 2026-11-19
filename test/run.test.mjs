// bcup run (B-772, C-090): start a program with secrets from the vault as environment
// variables, like 1Password's `op run` (C-080).
//
// What B-772 promises:
// - bcup run [--env <entry>]... [--env-file <file>]... [--allow-batch] [--allow-var NAME]...
//   -- <program> [args...]. Everything after `--` belongs to the program, --json too.
// - --env <entry>: the entry's custom fields become variables (title, username,
//   password, URL, notes and the other built-in fields of its type are left out).
// - --env-file: KEY=VALUE lines; comments, blank lines, `export `, single or double
//   quotes; no ${VAR} expansion, no multi-line values. A value bcup://Vault/Group/.../
//   Entry/field is looked up (path parts URL-decoded; vault part optional with one
//   vault). bcup:// values in the inherited environment are looked up too.
// - --env beats --env-file beats the inherited environment. Two --env entries that set
//   one name: exit 5. On Windows names match without regard to case.
// - One daemon request (resolve-env) returns every value or an error and nothing; on a
//   failure the program never starts. Exit codes as C-058 (2 usage, 3 not found,
//   4 locked, 5 ambiguous). Messages name a variable or a line, never a value.
// - Variable names must match ^[A-Za-z_][A-Za-z0-9_]*$; a field with another name is an
//   error, never skipped.
// - An --env entry cannot set PATH, PATHEXT, ComSpec, NODE_OPTIONS, LD_* or DYLD_*
//   unless --allow-var names it (a shared vault must not run code on this computer).
// - No shell. The program is looked up in absolute PATH folders only, never in the
//   working folder. Windows: PATHEXT order, .exe and .com run as they are; .cmd and
//   .bat only with --allow-batch, through cmd.exe /d /v:off /s /c with every argument
//   escaped twice; an argument with %, ! or a line break is refused; other extensions
//   are refused.
// - The program's exit code is bcup's exit code; killed by a signal: 128 + its number.
//   SIGINT, SIGTERM and SIGHUP are passed on. bcup prints nothing once the program runs.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ENTRY, ROOT, runCli, send, startDaemon, useTempHome, waitFor, makeFixtureVault } from "./helpers.mjs";

const home = useTempHome();

const PASSWORD = "run test password";
const WORK = path.join(home.home, "work.bcup");
const OTHER = path.join(home.home, "other.bcup");

const SECRETS = {
    apiKey: "run-secret-api-key-4Hq",
    dbUrl: "postgres://app:run-secret-db-8Zt@db.example/app",
    loader: "--require ./evil.js",
    clash: "run-secret-clash-2Wm",
    password: "run-secret-login-password-6Pv"
};

const isWindows = process.platform === "win32";
const posixOnly = isWindows ? "POSIX signals" : false;
const windowsOnly = isWindows ? false : "Windows only";

const cli = (args, options = {}) => runCli(args, { ...home.env, ...(options.env ?? {}) }, { cwd: home.home, ...options });

/** A program that prints its whole environment and its arguments as JSON */
const PRINT_ENV = path.join(home.home, "printenv.js");
writeFileSync(PRINT_ENV, "process.stdout.write(JSON.stringify({ env: process.env, args: process.argv.slice(2) }))");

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

let run;
async function runModule() {
    run ??= await import(pathToFileURL(path.join(ROOT, "dist", "cli", "run.js")).href);
    return run;
}

function extend(vault) {
    const env = vault.createGroup("Env");
    const app = env
        .createEntry("App")
        .setProperty("username", "app-user")
        .setProperty("password", SECRETS.password)
        .setProperty("URL", "https://app.example")
        .setProperty("notes", "not a variable")
        .setProperty("API_KEY", SECRETS.apiKey)
        .setProperty("DB_URL", SECRETS.dbUrl);
    env.createEntry("Loader").setProperty("NODE_OPTIONS", SECRETS.loader);
    env.createEntry("Clash").setProperty("API_KEY", SECRETS.clash);
    env.createEntry("BadName").setProperty("bad-name", "x");
    env.createEntry("Slash/Name").setProperty("TOKEN", "slash-token");
    return { appID: app.id };
}

describe("bcup run (B-772)", () => {
    let daemon;
    let workID;
    let otherID;

    before(async () => {
        await makeFixtureVault(WORK, PASSWORD, extend);
        await makeFixtureVault(OTHER, PASSWORD);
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

    test("help lists run", async () => {
        const result = await cli(["help"]);
        assert.match(result.stdout, /^  run /m);
    });

    describe("daemon: resolve-env", () => {
        test("an entry's custom fields only, and references in order", async () => {
            const reply = await send(home, "resolve-env", {
                entries: [{ id: workID, path: ["Env", "App"] }],
                refs: [
                    { id: workID, path: ["Env", "App"], field: "password" },
                    { id: workID, path: ["Email", "GitHub"], field: "username" }
                ]
            });
            assert.equal(reply.status, "ok", reply.error);
            assert.deepEqual(reply.payload.entries.map((item) => item.variables), [{ API_KEY: SECRETS.apiKey, DB_URL: SECRETS.dbUrl }]);
            assert.equal(reply.payload.entries[0].entry.title, "App");
            assert.deepEqual(reply.payload.refs.map((item) => item.value), [SECRETS.password, "octo"]);
        });

        test("all or nothing: one missing reference fails the whole request, without values", async () => {
            const reply = await send(home, "resolve-env", {
                entries: [{ id: workID, path: ["Env", "App"] }],
                refs: [{ id: workID, path: ["Env", "App"], field: "nope" }]
            });
            assert.equal(reply.status, "error");
            assert.equal(reply.code, "not_found");
            assert.equal(reply.payload, undefined);
            assertNoSecret(JSON.stringify(reply), "the error");
        });

        test("a locked vault: code locked", async () => {
            const reply = await send(home, "resolve-env", { refs: [{ id: otherID, path: ["Email", "GitHub"], field: "password" }] });
            assert.equal(reply.code, "locked");
        });

        test("a field that is not a valid variable name: usage, naming the field", async () => {
            const reply = await send(home, "resolve-env", { entries: [{ id: workID, path: ["Env", "BadName"] }] });
            assert.equal(reply.code, "usage");
            assert.match(reply.error, /bad-name/);
        });

        test("malformed requests are refused", async () => {
            for (const payload of [{}, { entries: "x" }, { refs: [{ id: workID, path: ["Env", "App"] }] }, { refs: [{ id: workID, path: ["Env", "App"], field: 3 }] }]) {
                const reply = await send(home, "resolve-env", payload);
                assert.equal(reply.code, "usage", JSON.stringify(payload));
            }
        });
    });

    describe("env file", () => {
        test("comments, blank lines, export and quotes; no expansion", async () => {
            const { parseEnvFile } = await runModule();
            const text = [
                "# a comment",
                "",
                "PLAIN=value",
                "export EXPORTED=yes",
                "SINGLE='a $HOME b'",
                'DOUBLE="c ${HOME} d"',
                "EMPTY=",
                "SPACED = trimmed  ",
                "EQUALS=a=b=c",
                "REF=bcup://work/Env/App/password"
            ].join("\n");
            assert.deepEqual(
                parseEnvFile(text, ".env").map(({ name, value }) => [name, value]),
                [
                    ["PLAIN", "value"],
                    ["EXPORTED", "yes"],
                    ["SINGLE", "a $HOME b"],
                    ["DOUBLE", "c ${HOME} d"],
                    ["EMPTY", ""],
                    ["SPACED", "trimmed"],
                    ["EQUALS", "a=b=c"],
                    ["REF", "bcup://work/Env/App/password"]
                ]
            );
        });

        test("errors name the file and line, never the value", async () => {
            const { parseEnvFile } = await runModule();
            for (const [text, line] of [
                ["OK=1\nno equals sign here-secret-1", 2],
                ["bad-name=secret-2", 1],
                ['OPEN="secret-3', 1],
                ["A=1\nA=secret-4", 2]
            ]) {
                assert.throws(
                    () => parseEnvFile(text, "my.env"),
                    (err) => {
                        assert.equal(err.code, "usage");
                        assert.match(err.message, new RegExp(`my\\.env:${line}\\b`));
                        assert.doesNotMatch(err.message, /secret-\d/);
                        return true;
                    },
                    text
                );
            }
        });
    });

    describe("references", () => {
        test("bcup:// parts are URL-decoded; the last part is the field", async () => {
            const { parseReference } = await runModule();
            assert.equal(parseReference("plain value"), null);
            assert.deepEqual(parseReference("bcup://work/Env/App/password"), { parts: ["work", "Env", "App"], field: "password" });
            assert.deepEqual(parseReference("bcup://Env/Slash%2FName/TOKEN"), { parts: ["Env", "Slash/Name"], field: "TOKEN" });
            for (const bad of ["bcup://", "bcup://App/password", "bcup://a/b/%zz", "bcup://a//b/c"]) {
                assert.throws(() => parseReference(bad), (err) => err.code === "usage", bad);
            }
        });
    });

    describe("merging", () => {
        test("--env beats --env-file beats inherited", async () => {
            const { mergeEnvironment } = await runModule();
            const merged = mergeEnvironment({
                platform: "linux",
                inherited: { A: "inherited", B: "inherited", C: "inherited" },
                file: { B: "file", C: "file" },
                entries: [{ C: "entry" }]
            });
            assert.deepEqual({ A: merged.A, B: merged.B, C: merged.C }, { A: "inherited", B: "file", C: "entry" });
        });

        test("two entries setting one name: ambiguous, naming it", async () => {
            const { mergeEnvironment } = await runModule();
            assert.throws(
                () => mergeEnvironment({ platform: "linux", inherited: {}, file: {}, entries: [{ API_KEY: "secret-a" }, { API_KEY: "secret-b" }] }),
                (err) => err.code === "ambiguous" && /API_KEY/.test(err.message) && !/secret-/.test(err.message)
            );
        });

        test("Windows: names match without regard to case, one key remains", async () => {
            const { mergeEnvironment } = await runModule();
            const merged = mergeEnvironment({ platform: "win32", inherited: { Path: "C:\\old" }, file: { PATH: "C:\\new" }, entries: [] });
            assert.deepEqual(Object.keys(merged).filter((key) => key.toUpperCase() === "PATH"), ["PATH"]);
            assert.equal(merged.PATH, "C:\\new");
            assert.throws(
                () => mergeEnvironment({ platform: "win32", inherited: {}, file: {}, entries: [{ api_key: "1" }, { API_KEY: "2" }] }),
                (err) => err.code === "ambiguous"
            );
        });

        test("loader variables from entries need --allow-var", async () => {
            const { checkEntryVariables } = await runModule();
            for (const name of ["PATH", "Path", "PATHEXT", "ComSpec", "NODE_OPTIONS", "LD_PRELOAD", "ld_library_path", "DYLD_INSERT_LIBRARIES"]) {
                assert.throws(() => checkEntryVariables([name], []), (err) => err.code === "usage" && err.message.includes("--allow-var"), name);
            }
            assert.doesNotThrow(() => checkEntryVariables(["NODE_OPTIONS"], ["NODE_OPTIONS"]));
            assert.doesNotThrow(() => checkEntryVariables(["API_KEY", "PATHS", "MY_PATH"], []));
        });
    });

    describe("finding the program", () => {
        let dir;
        before(() => {
            dir = mkdtempSync(path.join(tmpdir(), "bcup-run-find-"));
            for (const sub of ["bin", "cwd", "rel"]) mkdirSync(path.join(dir, sub));
            for (const file of ["bin/tool.exe", "bin/shim.cmd", "bin/script.js", "cwd/planted.exe", "rel/relonly.exe"]) {
                writeFileSync(path.join(dir, file), "");
            }
        });
        after(() => rmSync(dir, { recursive: true, force: true }));

        test("Windows rules: PATHEXT, batch flagged, other extensions refused, never the working folder", async () => {
            const { findProgram } = await runModule();
            const env = { PATH: [path.join(dir, "bin"), "rel", ""].join(";"), PATHEXT: ".COM;.EXE;.BAT;.CMD;.JS" };
            const opts = { platform: "win32", env, cwd: path.join(dir, "cwd") };
            assert.deepEqual(findProgram("tool", opts), { file: path.join(dir, "bin", "tool.exe"), batch: false });
            assert.deepEqual(findProgram("shim", opts), { file: path.join(dir, "bin", "shim.cmd"), batch: true });
            assert.equal(findProgram("planted", opts), null, "the working folder is not searched");
            assert.equal(findProgram("relonly", opts), null, "relative PATH entries are skipped");
            assert.equal(findProgram("script", opts), null, ".js from PATHEXT is not run");
            assert.throws(() => findProgram("script.js", opts), (err) => err.code === "usage");
        });

        test("Windows: batch command line escapes twice and refuses %, ! and line breaks", async () => {
            const { batchCommandLine } = await runModule();
            const line = batchCommandLine("C:\\t\\npm.cmd", ["a&b"]);
            assert.ok(line.includes('^^^"a^^^&b^^^"'), line);
            for (const bad of ["50%", "%PATH%", "hey!", "a\nb", "a\rb"]) {
                assert.throws(() => batchCommandLine("C:\\t\\npm.cmd", [bad]), (err) => err.code === "usage", JSON.stringify(bad));
            }
        });

        test("exit code: the program's own, or 128 + the signal number", async () => {
            const { exitCodeFor } = await runModule();
            assert.equal(exitCodeFor(0, null), 0);
            assert.equal(exitCodeFor(7, null), 7);
            assert.equal(exitCodeFor(null, "SIGTERM"), 128 + constants.signals.SIGTERM);
            assert.equal(exitCodeFor(null, "SIGKILL"), 128 + constants.signals.SIGKILL);
        });
    });

    describe("bcup run, end to end", () => {
        test("--env, --env-file with a reference, and an inherited reference", async () => {
            const envFile = path.join(home.home, "app.env");
            writeFileSync(envFile, "FROM_FILE=plain\nREF=bcup://work/Env/App/password\nAPI_KEY=file-loses\n");
            const result = await cli(["run", "--env", "work/Env/App", "--env-file", envFile, "--", "node", PRINT_ENV], {
                env: { INHERITED_REF: "bcup://work/Email/GitHub/username" }
            });
            assert.equal(result.code, 0, result.stderr);
            const { env } = printed(result);
            const pick = (names) => Object.fromEntries(names.map((name) => [name, env[name] ?? null]));
            assert.deepEqual(pick(["API_KEY", "DB_URL", "FROM_FILE", "REF", "INHERITED_REF"]), {
                API_KEY: SECRETS.apiKey,
                DB_URL: SECRETS.dbUrl,
                FROM_FILE: "plain",
                REF: SECRETS.password,
                INHERITED_REF: "octo"
            });
            // The standard fields are not variables (Windows adds USERNAME itself, so look at values)
            const values = Object.entries(env).filter(([name]) => name !== "REF").map(([, value]) => value);
            for (const standard of ["app-user", SECRETS.password, "https://app.example", "not a variable"]) {
                assert.ok(!values.includes(standard), `${standard} reached the program as a variable`);
            }
            assert.equal(result.stderr, "", "bcup prints nothing of its own");
        });

        test("the program's arguments are its own, --json included", async () => {
            const result = await cli(["run", "--env", "work/Env/App", "--", "node", PRINT_ENV, "--json", "--help", "a b"]);
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(printed(result).args, ["--json", "--help", "a b"]);
        });

        test("the program's exit code comes back", async () => {
            const result = await cli(["run", "--", "node", "-e", "process.exit(7)"]);
            assert.equal(result.code, 7);
        });

        test("a locked vault: exit 4, the program never starts, and --json after -- does not switch bcup to JSON", async () => {
            const marker = path.join(home.home, "started-locked");
            const result = await cli([
                "run", "--env-file", writeEnv("locked.env", "X=bcup://other/Email/GitHub/password"),
                "--", "node", "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`, "--json"
            ]);
            assert.equal(result.code, 4);
            assert.ok(!existsSync(marker), "the program ran");
            assert.equal(result.stdout, "");
            assert.match(result.stderr, /^bcup: /);
        });

        test("failures before the start: not found 3, clash 5, bad file 2, loader variable 2; no values shown", async () => {
            const marker = path.join(home.home, "started-fail");
            const program = ["--", "node", "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`];
            const cases = [
                [["--env", "work/Env/Nope"], 3],
                [["--env", "work/Env/App", "--env", "work/Env/Clash"], 5],
                [["--env-file", writeEnv("bad.env", "this line is wrong")], 2],
                [["--env", "work/Env/Loader"], 2],
                [["--env", "work/Env/BadName"], 2],
                // Node 24 itself checks every --env-file on its command line, also after the
                // script, and exits 9 when the file is missing (it never loads it): bcup's own
                // answer, 3, is what a Node without that check gives
                [["--env-file", path.join(home.home, "missing.env")], [3, 9]]
            ];
            for (const [args, code] of cases) {
                const result = await cli(["run", ...args, ...program]);
                const expected = Array.isArray(code) ? code : [code];
                assert.ok(expected.includes(result.code), `${args.join(" ")}: exit ${result.code}, expected ${expected.join(" or ")}: ${result.stderr}`);
                assert.ok(!existsSync(marker), `${args.join(" ")}: the program ran`);
                assertNoSecret(result.stdout + result.stderr, args.join(" "));
            }
        });

        test("--allow-var lets an entry set a loader variable", async () => {
            const result = await cli(["run", "--env", "work/Env/Loader", "--allow-var", "NODE_OPTIONS", "--", "node", "-e", "process.exit(0)"]);
            // node refuses --require ./evil.js (no such file): the variable did reach it
            assert.notEqual(result.code, 2, result.stderr);
            assert.match(result.stderr, /evil\.js/);
        });

        test("usage: no program, or no --", async () => {
            for (const args of [["run"], ["run", "--env", "work/Env/App"], ["run", "--"]]) {
                const result = await cli(args);
                assert.equal(result.code, 2, args.join(" "));
            }
            const json = await cli(["run", "--env", "work/Env/App", "--json"]);
            assert.equal(json.code, 2);
            assert.equal(JSON.parse(json.stdout).error.code, "usage");
        });

        test("no -- before a program (PowerShell drops a bare one, B-806): says so, on Windows with the quoting hint", async () => {
            // What bcup.ps1 passes on for `bcup run --env x -- node -v` and `... -- node --no-warnings -v`
            for (const args of [
                ["run", "--env", "work/Env/App", "node", "-v"],
                ["run", "--env", "work/Env/App", "node", "--no-warnings", "-v"]
            ]) {
                const result = await cli(args);
                assert.equal(result.code, 2, args.join(" "));
                assert.match(result.stderr, /needs -- before the program/, args.join(" "));
                assert.doesNotMatch(result.stderr, /Wrong number of arguments|Unknown option/, args.join(" "));
                if (process.platform === "win32") assert.match(result.stderr, /In PowerShell, write '--'/, args.join(" "));
                else assert.doesNotMatch(result.stderr, /PowerShell/, args.join(" "));
            }
            const help = await cli(["run", "--help"]);
            assert.equal(help.code, 0, help.stderr);
            assert.match(help.stdout, /bcup run/);
        });

        test("an unknown program: exit 3", async () => {
            const result = await cli(["run", "--", "no-such-program-b772"]);
            assert.equal(result.code, 3, result.stderr);
        });

        test("Windows: a .cmd needs --allow-batch, then gets its arguments intact", { skip: windowsOnly }, async () => {
            // A space in the folder, as in C:\Program Files\nodejs\npm.cmd
            const bin = path.join(home.home, "batch bin");
            mkdirSync(bin, { recursive: true });
            writeFileSync(path.join(bin, "argv.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
            writeFileSync(path.join(bin, "shim.cmd"), '@ECHO off\r\nnode "%~dp0\\argv.js" %*\r\n');
            const env = { PATH: `${bin};${process.env.PATH}` };
            const refused = await cli(["run", "--", "shim", "x"], { env });
            assert.equal(refused.code, 2);
            assert.match(refused.stderr, /--allow-batch/);
            const canary = path.join(home.home, "PWNED.txt");
            const args = ["plain", "a&b", 'q"uote', "trail\\", `x" & echo PWNED> "${canary}" & "`, "(p)", "^c", ""];
            const result = await cli(["run", "--allow-batch", "--", "shim", ...args], { env });
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(JSON.parse(result.stdout), args);
            assert.ok(!existsSync(canary), "an argument ran as a command");
            const percent = await cli(["run", "--allow-batch", "--", "shim", "%PATH%"], { env });
            assert.equal(percent.code, 2);
        });

        test("signals are passed on, and a killed program gives 128 + the signal", { skip: posixOnly }, async () => {
            const marker = path.join(home.home, "got-sigterm");
            const script = `process.on("SIGTERM", () => { require("fs").writeFileSync(${JSON.stringify(marker)}, ""); process.exit(0); }); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);`;
            const proc = spawn(process.execPath, [ENTRY, "run", "--", "node", "-e", script], { env: home.env, cwd: home.home, stdio: ["ignore", "pipe", "pipe"] });
            let out = "";
            proc.stdout.on("data", (chunk) => (out += chunk));
            const exited = new Promise((resolve) => proc.on("exit", (code, signal) => resolve({ code, signal })));
            await waitFor(async () => out.includes("ready"), 10000, "the program to start");
            proc.kill("SIGTERM");
            const { code } = await exited;
            assert.ok(existsSync(marker), "the program did not get SIGTERM");
            assert.equal(code, 0);

            const killed = await cli(["run", "--", "node", "-e", 'process.kill(process.pid, "SIGKILL")']);
            assert.equal(killed.code, 128 + constants.signals.SIGKILL);
        });
    });
});

function writeEnv(name, text) {
    const file = path.join(home.home, name);
    writeFileSync(file, `${text}\n`);
    return file;
}
