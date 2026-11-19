// bcup setup's shell lines (B-795, security review F1, C-095): the function that
// `bcup setup <preset> --entry <path>` prints for the user to paste into a shell's
// startup file. A slip in quoting there runs code at every shell start, and the path
// may hold titles from a shared vault, so these tests run every line in the real shell.
//
// The contract (source/cli/shellLine.ts, dist/cli/shellLine.js):
// - shellFunction({ shell, preset, program, entry: { path?, id? } }) returns the text of
//   one function named after the program. Called with arguments, it runs
//   bcup run --preset <preset> --entry <path> -- <program> <arguments...>
//   (or --id <id> in place of --entry <path>), passing every argument through as it is.
// - Shells: bash, zsh, fish, powershell. Functions, never aliases: an alias body is
//   parsed a second time when it is used.
// - The path goes into the line only when isSafePath(path) is true: Unicode letters and
//   digits, space and . , : + @ / _ - and nothing else, not starting with -. Any other
//   path falls back to --id <entry id> (a UUID). Typographic quotes count as quotes in
//   PowerShell 7 (checked 2026-11-19), so they are never safe.
// - PowerShell drops an unquoted -- when it calls a function or a script (npm's bcup.ps1
//   shim is one), so the line passes '--' quoted.
// - Usage errors (exit 2): an unknown shell; a preset or program name that is not
//   [A-Za-z0-9][A-Za-z0-9._-]*; an unsafe path with no id; an id that is not a UUID.
//
// Not covered here: a user who types an unquoted -- when calling the function in
// PowerShell loses it before the function runs (PowerShell's own parsing).
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./helpers.mjs";

const { shellFunction, isSafePath, SHELLS } = await import(pathToFileURL(path.join(ROOT, "dist", "cli", "shellLine.js")).href);

const isWindows = process.platform === "win32";
const ID = "0c7a3f52-9d1e-4b8a-a6f4-2e5d8c1b9f07";
const work = mkdtempSync(path.join(tmpdir(), "bcup-shell-line-"));
after(() => rmSync(work, { recursive: true, force: true }));

/** Characters that must never reach a shell line, each on its own */
const UNSAFE = [
    "'", '"', "`", "$", "\\", ";", "&", "|", "<", ">", "(", ")", "{", "}", "[", "]", "*", "?", "!", "%", "#", "~", "=", "^",
    "\n", "\r", "\t", "\0",
    "\u2018", "\u2019", "\u201A", "\u201B", "\u201C", "\u201D", "\u201E", // typographic quotes
    "\u2013", "\u2014", // en and em dash (PowerShell reads them as -)
    "\u00A0", "\u200B", "\u202E" // no-break space, zero width space, right-to-left override
];

/** Paths that are safe and must arrive exactly as typed */
const SAFE_PATHS = ["Work/Tokens/GitHub", "Arbeit/Schlüssel/Zugang 1", "a-b.c,d:e+f@g/h_i/Ü 9"];

/** Payloads that would run code if a quote were broken; each would create a canary file */
const PAYLOADS = [
    "Work/x'; touch canary; echo '/y",
    "Work/x\u2019; New-Item canary; echo \u2018/y",
    "Work/$(touch canary)/y",
    "Work/`touch canary`/y",
    "Work/x\"; touch canary; echo \"/y",
    "Work/x\\'; touch canary; echo \\'/y",
    "Work/x$(New-Item canary)/y",
    "Work/x\ntouch canary\n/y"
];

/** Arguments the user passes when calling the function: all must arrive unchanged */
const USER_ARGS = ["pr", "list", "two words", "$(touch canary)", "a'b", 'a"b', "back\\slash", "*", "--", "--json", "%PATH%"];

// ---------------------------------------------------------------- the safe set

describe("isSafePath", () => {
    test("letters, digits, space and . , : + @ / _ - are safe", () => {
        for (const value of SAFE_PATHS) assert.equal(isSafePath(value), true, value);
    });

    test("every other character makes a path unsafe", () => {
        for (const char of UNSAFE) {
            assert.equal(isSafePath(`Work/a${char}b/Entry`), false, JSON.stringify(char));
        }
    });

    test("an empty path or one starting with - is unsafe", () => {
        assert.equal(isSafePath(""), false);
        assert.equal(isSafePath("-Work/Group/Entry"), false);
    });
});

// ---------------------------------------------------------------- argument checks

describe("shellFunction refuses what it cannot print safely", () => {
    const base = { shell: "bash", preset: "gh", program: "gh", entry: { path: "Work/Tokens/GitHub" } };
    const refuses = (options, label) =>
        assert.throws(() => shellFunction(options), (err) => err.code === "usage", label);

    test("the four shells are named", () => {
        assert.deepEqual([...SHELLS].sort(), ["bash", "fish", "powershell", "zsh"]);
    });

    test("an unknown shell", () => {
        for (const shell of ["cmd", "sh", "", "Bash"]) refuses({ ...base, shell }, shell);
    });

    test("a preset or program name outside [A-Za-z0-9][A-Za-z0-9._-]*", () => {
        for (const name of ["", "-gh", "gh;x", "gh x", "../gh", "g$h", "gh\u2019", "gh\n"]) {
            refuses({ ...base, preset: name }, `preset ${JSON.stringify(name)}`);
            refuses({ ...base, program: name }, `program ${JSON.stringify(name)}`);
        }
    });

    test("an unsafe path with no id", () => {
        refuses({ ...base, entry: { path: PAYLOADS[0] } });
    });

    test("an id that is not a UUID", () => {
        for (const id of ["", "abc", `${ID}; x`, `'${ID}'`]) refuses({ ...base, entry: { path: PAYLOADS[0], id } }, id);
    });

    test("no path and no id", () => {
        refuses({ ...base, entry: {} });
    });

    test("a safe path is used even when an id is given; an unsafe one is never printed", () => {
        assert.match(shellFunction({ ...base, entry: { path: "Work/Tokens/GitHub", id: ID } }), /Work\/Tokens\/GitHub/);
        for (const payload of PAYLOADS) {
            const text = shellFunction({ ...base, entry: { path: payload, id: ID } });
            assert.ok(text.includes(ID), payload);
            assert.ok(!text.includes("canary"), payload);
        }
    });

    test("bash and zsh get a function, never an alias", () => {
        for (const shell of ["bash", "zsh"]) assert.doesNotMatch(shellFunction({ ...base, shell }), /^\s*alias\b/m);
    });
});

// ---------------------------------------------------------------- the real shells

/** Git's bash on Windows (the `bash` on PATH there is WSL's launcher), else PATH */
function findShell(name) {
    if (isWindows && name === "bash") {
        const git = "C:\\Program Files\\Git\\bin\\bash.exe";
        return existsSync(git) ? git : null;
    }
    if (isWindows && name !== "powershell") return null;
    const command = name === "powershell" ? "pwsh" : name;
    const found = spawnSync(isWindows ? "where.exe" : "sh", isWindows ? [command] : ["-c", `command -v ${command}`], { encoding: "utf8" });
    const first = (found.stdout ?? "").split(/\r?\n/)[0].trim();
    return found.status === 0 && first ? first : null;
}

/** C:\a\b -> /c/a/b for Git's bash */
const posixPath = (dir) => (isWindows ? dir.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`).replace(/\\/g, "/") : dir);

/** POSIX single quotes for the test's own call line */
const sq = (value) => `'${value.replace(/'/g, "'\\''")}'`;
/** fish single quotes: \ and ' are escaped inside them */
const fq = (value) => `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
/** PowerShell single quotes for the test's own call line (ASCII apostrophe doubled) */
const pq = (value) => `'${value.replace(/'/g, "''")}'`;

/** A stub bcup on PATH that prints its arguments NUL-separated: a sh script, and a .ps1 like npm's shim */
function makeStub() {
    const dir = mkdtempSync(path.join(work, "stub-"));
    const sh = path.join(dir, "bcup");
    writeFileSync(sh, "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\0' \"$a\"; done\n");
    chmodSync(sh, 0o755);
    writeFileSync(
        path.join(dir, "bcup.ps1"),
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n" +
            "foreach ($a in $args) { [Console]::Out.Write([string]$a + [char]0) }\n"
    );
    return dir;
}

/** Run one shell script in a fresh folder; resolves the argv the stub saw and the folder */
function runIn(shell, exe, script) {
    const cwd = mkdtempSync(path.join(work, `${shell}-`));
    let result;
    if (shell === "powershell") {
        const encoded = Buffer.from(script, "utf16le").toString("base64");
        result = spawnSync(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { cwd, encoding: "utf8" });
    } else {
        result = spawnSync(exe, ["-c", script], { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C.UTF-8" } });
    }
    const argv = (result.stdout ?? "").split("\0");
    argv.pop();
    return { argv, cwd, status: result.status, stderr: result.stderr };
}

function scriptFor(shell, stubDir, definition, program, args) {
    switch (shell) {
        case "bash":
        case "zsh":
            return `PATH=${sq(posixPath(stubDir))}:"$PATH"\n${definition}\n${program} ${args.map(sq).join(" ")}\n`;
        case "fish":
            return `set -x PATH ${fq(stubDir)} $PATH\n${definition}\n${program} ${args.map(fq).join(" ")}\n`;
        case "powershell":
            return (
                "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n" +
                `$env:PATH = ${pq(stubDir)} + [IO.Path]::PathSeparator + $env:PATH\n` +
                `${definition}\n${program} ${args.map(pq).join(" ")}\n`
            );
    }
}

const expected = (preset, program, entryArgs, args) => ["run", "--preset", preset, ...entryArgs, "--", program, ...args];

/** CI names the shells it installed (BCUP_TEST_SHELLS=bash,zsh,fish): a missing one fails instead of skipping */
const REQUIRED = (process.env.BCUP_TEST_SHELLS ?? "").split(",").map((item) => item.trim()).filter(Boolean);

for (const shell of ["bash", "zsh", "fish", "powershell"]) {
    const exe = findShell(shell);
    if (!exe && REQUIRED.includes(shell)) {
        test(`${shell} is required here (BCUP_TEST_SHELLS) but not installed`, () => assert.fail(`${shell} not found`));
        continue;
    }
    const skip = exe ? false : `${shell} is not installed here`;

    describe(`${shell}: the printed function, run in the real shell`, { skip }, () => {
        const stub = exe ? makeStub() : null;
        const check = (entry, entryArgs, args = USER_ARGS, preset = "gh", program = "gh") => {
            const definition = shellFunction({ shell, preset, program, entry });
            const run = runIn(shell, exe, scriptFor(shell, stub, definition, program, args));
            assert.deepEqual(readdirSync(run.cwd), [], "the line ran code: it created a file");
            assert.equal(run.status, 0, `${shell} exited ${run.status}: ${run.stderr}`);
            assert.deepEqual(run.argv, expected(preset, program, entryArgs, args));
        };

        for (const value of SAFE_PATHS) {
            test(`safe path ${JSON.stringify(value)} arrives exactly as typed, with every user argument unchanged`, () => {
                check({ path: value }, ["--entry", value]);
            });
        }

        for (const payload of PAYLOADS) {
            test(`hostile path ${JSON.stringify(payload)} is never printed: the entry goes by id, and nothing runs`, () => {
                check({ path: payload, id: ID }, ["--id", ID]);
            });
        }

        test("a program name with a dot or dash, and no user arguments", () => {
            check({ path: "Work/Tokens/Sentry" }, ["--entry", "Work/Tokens/Sentry"], [], "sentry-cli", "sentry-cli");
            check({ path: "Work/Tokens/Fly" }, ["--entry", "Work/Tokens/Fly"], [], "flyctl", "fly.io");
        });

        test("allowBatch puts --allow-batch on the line, visibly (npm on Windows is a .cmd file)", () => {
            const definition = shellFunction({ shell, preset: "npm", program: "npm", entry: { path: "Work/Tokens/NPM" }, allowBatch: true });
            const run = runIn(shell, exe, scriptFor(shell, stub, definition, "npm", ["publish"]));
            assert.equal(run.status, 0, run.stderr);
            assert.deepEqual(run.argv, ["run", "--preset", "npm", "--entry", "Work/Tokens/NPM", "--allow-batch", "--", "npm", "publish"]);
        });

        test("defining the function twice (a profile loaded twice) still works", () => {
            const definition = shellFunction({ shell, preset: "gh", program: "gh", entry: { path: "Work/Tokens/GitHub" } });
            const run = runIn(shell, exe, scriptFor(shell, stub, `${definition}\n${definition}`, "gh", ["x"]));
            assert.equal(run.status, 0, run.stderr);
            assert.deepEqual(run.argv, expected("gh", "gh", ["--entry", "Work/Tokens/GitHub"], ["x"]));
        });
    });
}
