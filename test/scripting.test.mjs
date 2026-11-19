// Scripting (B-330, upstream #9 "allow arguments to override the prompting"): every
// command runs with --json and no terminal (stdin is a closed pipe), in the order a
// script would use them.
//
// What B-330 promises:
// - Every command prints one JSON object { "version": 1, ... } on stdout with --json,
//   and an error as { "version": 1, "error": { code, message } }.
// - A prompt never waits for a terminal that is not there: it exits 2 and names the
//   flag that replaces it (--password-stdin, --stdin, --generate, --yes).
// - --version --json: { "version": 1, "cli": "<package version>" }. `version` stays the
//   JSON format version, so the cli's own version is `cli`.
// - help stays text, also with --json (it is for people).
// - Every command of the cli is in this sweep: a new command fails the test until it is.
//   copy and ssh add run here only up to a usage error (exit 2) so the sweep never
//   touches the clipboard or an agent; their success JSON is checked in
//   entries.test.mjs and ssh.test.mjs. run too: its output is the program's own
//   (run.test.mjs).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, runCli, startDaemon, useTempHome } from "./helpers.mjs";

const home = useTempHome();
const { version } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

const PASSWORD_IN = "scripting test password\n";
const VAULT = path.join(home.home, "script.bcup");
const CSV = path.join(home.home, "script.csv");
const OTP_URI = "otpauth://totp/A:a?secret=JBSWY3DPEHPK3PXP&issuer=A\n";
const TEMPLATE = path.join(home.home, "script.tpl");
const INJECTED = path.join(home.home, "script.out");
const ENV_FILE = path.join(home.home, "script.env");

const cli = (args, input) => runCli([...args, "--json"], home.env, { cwd: home.home, input });

/**
 * [command, args after the command words, stdin or null, expected exit code, and for a
 * prompt without a terminal the flag its message must name]
 */
const SWEEP = [
    ["vault add", [VAULT, "--create", "--name", "s", "--password-stdin"], PASSWORD_IN, 0],
    ["status", [], null, 0],
    ["vault list", [], null, 0],
    ["lock", ["s"], null, 0],
    ["unlock", ["s"], null, 2, /--password-stdin/],
    ["unlock", ["s", "--password-stdin"], PASSWORD_IN, 0],
    ["lock", ["--all"], null, 0],
    ["unlock", ["s", "--password-stdin"], PASSWORD_IN, 0],
    ["generate", ["--length", "20"], null, 0],
    ["group add", ["s/Work"], null, 0],
    ["group add", ["s/Old"], null, 0],
    ["entry add", ["s/Work/Mail"], null, 2, /--password-stdin or --generate/],
    ["entry add", ["s/Work/Mail", "--username", "me", "--url", "https://a.example", "--password-stdin"], "mail pass\n", 0],
    ["entry add", ["s/Work/Gen", "--generate"], null, 0],
    ["list", [], null, 0],
    ["get", ["s/Work/Mail"], null, 0],
    ["copy", ["s/Work/Mail", "--clear-after", "0"], null, 2],
    // No `--` and program: the sweep's --json lands after the command, so only up to the usage error
    ["run", ["--env", "s/Work/Mail"], null, 2],
    ["inject", ["--input", TEMPLATE, "--output", INJECTED], null, 0],
    ["env import", ["s/Work/Envy", "--input", ENV_FILE, "--create"], null, 0],
    ["env show", ["s/Work/Envy"], null, 0],
    ["preset list", [], null, 0],
    ["setup", ["gh", "s/Work/Mail", "--shell", "bash"], null, 0],
    ["helper git", ["https://git.example", "s/Work/Mail"], null, 0],
    ["helper aws", ["work", "s/Work/Mail"], null, 0],
    ["helper docker", ["registry.example", "s/Work/Mail"], null, 0],
    ["helper list", [], null, 0],
    ["helper docker", ["registry.example", "--remove"], null, 0],
    ["search", ["mail"], null, 0],
    ["entry edit", ["s/Work/Mail", "--title", "Mail2"], null, 0],
    ["entry set", ["s/Work/Mail2", "otp"], null, 2, /--stdin/],
    ["entry set", ["s/Work/Mail2", "otp", "--stdin"], OTP_URI, 0],
    ["otp", ["s/Work/Mail2", "--field", "otp"], null, 0],
    ["entry set", ["s/Work/Mail2", "notes", "--stdin"], "line 1\nline 2\n", 0],
    ["entry unset", ["s/Work/Mail2", "notes"], null, 0],
    ["ssh add", ["s/Work/Mail2", "--lifetime", "0"], null, 2],
    ["entry move", ["s/Work/Gen", "Old"], null, 0],
    ["group rename", ["s/Old", "Older"], null, 0],
    ["group move", ["s/Older", "Work"], null, 0],
    ["export", ["s", "--output", CSV], null, 0],
    ["import", ["s", "--input", CSV, "--format", "buttercup-csv"], null, 0],
    ["entry delete", ["s/Work/Mail2"], null, 0],
    ["entry delete", ["s/Work/Mail2", "--permanent"], null, 2, /--yes/],
    ["group delete", ["s/Work", "--permanent"], null, 2, /--yes/],
    ["group delete", ["s/Work", "--permanent", "--yes"], null, 0],
    ["vault remove", ["s"], null, 0],
    ["daemon stop", [], null, 0]
];

/** Commands with their own checks instead of a sweep step */
const NOT_SWEPT = new Set(["help", "credential git", "credential aws"]); // tool protocols, not JSON: credhelpers.test.mjs

describe("scripting (B-330)", () => {
    let daemon;

    before(async () => {
        writeFileSync(TEMPLATE, "pass: {{ bcup://s/Work/Mail/password }}\n");
        writeFileSync(ENV_FILE, "API_KEY=script-key\n");
        daemon = await startDaemon(home);
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("every command of the cli is in the sweep", async () => {
        const { COMMAND_NAMES } = await import(pathToFileURL(path.join(ROOT, "dist", "cli", "main.js")).href);
        assert.ok(Array.isArray(COMMAND_NAMES) && COMMAND_NAMES.length > 0, "main.js exports COMMAND_NAMES");
        const swept = new Set(SWEEP.map(([command]) => command));
        const missing = COMMAND_NAMES.filter((name) => !swept.has(name) && !NOT_SWEPT.has(name));
        assert.deepEqual(missing, [], "add these to SWEEP");
    });

    test("the user guide's JSON table has a row for every command, and names no other (B-708)", async () => {
        const { COMMAND_NAMES } = await import(pathToFileURL(path.join(ROOT, "dist", "cli", "main.js")).href);
        const guide = readFileSync(path.join(ROOT, "docs", "guide.md"), "utf8");
        const table = guide.slice(guide.indexOf("### JSON output per command"), guide.indexOf("## Security"));
        assert.ok(table.length > 0, "docs/guide.md has a JSON output section before Security");
        const rows = [...table.matchAll(/^\| `([a-z]+(?: [a-z]+)?)` \|/gm)].map((match) => match[1]);
        const documented = new Set(rows);
        assert.equal(documented.size, rows.length, "a command has two rows");
        assert.deepEqual(rows.filter((name) => !COMMAND_NAMES.includes(name)), [], "rows for commands that do not exist");
        assert.deepEqual(COMMAND_NAMES.filter((name) => name !== "help" && !documented.has(name)), [], "commands without a row");
        for (const anchor of ["vaults-and-entries", "secrets-for-other-programs", "scripting", "security"]) {
            assert.ok(guide.includes(`](#${anchor})`), `the contents link to #${anchor}`);
        }
        assert.match(readFileSync(path.join(ROOT, "README.md"), "utf8"), /\]\(docs\/guide\.md\)/, "the README links to the guide");
    });

    for (const [command, args, input, code, message] of SWEEP) {
        const label = `bcup ${command} ${args.join(" ").replace(home.home, "~")}`.trim();
        test(`${label}: exit ${code}, JSON on stdout`, async () => {
            const result = await cli([...command.split(" "), ...args], input);
            assert.equal(result.code, code, `exit ${result.code}: ${result.stdout}${result.stderr}`);
            let parsed;
            try {
                parsed = JSON.parse(result.stdout);
            } catch {
                assert.fail(`not JSON: ${result.stdout}`);
            }
            assert.equal(parsed.version, 1);
            if (code === 0) {
                assert.equal(parsed.error, undefined);
            } else {
                assert.equal(typeof parsed.error?.message, "string");
                if (code === 2) assert.equal(parsed.error.code, "usage");
                if (message) assert.match(parsed.error.message, message);
            }
        });
    }

    test("--version --json: the JSON format version and the cli's version", async () => {
        const result = await runCli(["--version", "--json"], home.env, { cwd: home.home });
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { version: 1, cli: version });
    });

    test("--version without --json is still the bare version", async () => {
        const result = await runCli(["--version"], home.env, { cwd: home.home });
        assert.equal(result.stdout.trim(), version);
    });

    test("help stays text with --json", async () => {
        const result = await runCli(["help", "--json"], home.env, { cwd: home.home });
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /^Usage: bcup /);
    });
});
