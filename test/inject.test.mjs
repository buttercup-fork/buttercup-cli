// bcup inject (B-773, C-091): fill {{ bcup://... }} placeholders in a template, like
// 1Password's `op inject` (C-080).
//
// What B-773 promises:
// - bcup inject --input <template> --output <file>|- [--force]. --output is required;
//   `-` writes to stdout (for a pipe) and cannot be combined with --json.
// - Only {{ ... }} whose content starts with bcup:// is replaced (spaces around the
//   reference ignored, paths as in bcup run: URL-decoded, vault part optional with one
//   vault). Every other {{ }} and every byte around them stays as it is, CRLF included.
// - Values go in as stored, with no escaping.
// - One daemon request (resolve-env), all or nothing: a missing reference (3) or a
//   locked vault (4) writes no file. Messages name the template line, never a value.
// - The output file follows export's rules (shared code): new, mode 0600, never through
//   a symlink; an existing path is refused (exit 1) unless --force; checked before any
//   secret leaves the daemon; a warning on stderr.
// - Refused (exit 2): the template as its own output, a template over 10 MiB. A missing
//   template: exit 3.
// - --json: { version: 1, output, references } (the number of placeholders), no values.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, makeFixtureVault, runCli, send, startDaemon, useTempHome } from "./helpers.mjs";

const home = useTempHome();
const posix = process.platform !== "win32";

const PASSWORD = "inject test password";
const WORK = path.join(home.home, "work.bcup");
const OTHER = path.join(home.home, "other.bcup");
const at = (name) => path.join(home.home, name);

const SECRETS = {
    apiKey: "inject-secret-api-key-3Rw",
    multi: "-----BEGIN KEY-----\ninject-secret-line-9Kd\n-----END KEY-----",
    quoted: 'inject "secret" quote-5Tn'
};

const cli = (args, options = {}) => runCli(args, { ...home.env, ...(options.env ?? {}) }, { cwd: home.home, ...options });

function assertNoSecret(text, label) {
    for (const value of [...Object.values(SECRETS), "fixture-secret-password-7Q2"]) {
        assert.ok(!text.includes(value), `${label} shows a secret value`);
    }
}

let inject;
async function injectModule() {
    inject ??= await import(pathToFileURL(path.join(ROOT, "dist", "cli", "inject.js")).href);
    return inject;
}

function extend(vault) {
    const dev = vault.createGroup("Dev");
    dev.createEntry("My App")
        .setProperty("API_KEY", SECRETS.apiKey)
        .setProperty("KEY", SECRETS.multi)
        .setProperty("QUOTED", SECRETS.quoted);
    return {};
}

const TEMPLATE = [
    "# config for {{ .Values.name }}",
    "api_key: {{ bcup://work/Dev/My App/API_KEY }}",
    "again: {{bcup://work/Dev/My%20App/API_KEY}}",
    "password: '{{   bcup://work/Email/GitHub/password   }}'",
    "actions: ${{ secrets.TOKEN }}",
    "key: |",
    "{{ bcup://work/Dev/My App/KEY }}",
    "quoted: {{ bcup://work/Dev/My App/QUOTED }}",
    "unicode: café ✓ {{ not bcup }}"
].join("\r\n") + "\r\n";

const FILLED = [
    "# config for {{ .Values.name }}",
    `api_key: ${SECRETS.apiKey}`,
    `again: ${SECRETS.apiKey}`,
    "password: 'fixture-secret-password-7Q2'",
    "actions: ${{ secrets.TOKEN }}",
    "key: |",
    SECRETS.multi,
    `quoted: ${SECRETS.quoted}`,
    "unicode: café ✓ {{ not bcup }}"
].join("\r\n") + "\r\n";

describe("bcup inject (B-773)", () => {
    let daemon;

    before(async () => {
        await makeFixtureVault(WORK, PASSWORD, extend);
        await makeFixtureVault(OTHER, PASSWORD);
        daemon = await startDaemon(home);
        for (const [name, file] of [["work", WORK], ["other", OTHER]]) {
            const reply = await send(home, "add-vault", { initialise: false, masterPassword: PASSWORD, name, path: file, type: "file" });
            assert.equal(reply.status, "ok", reply.error);
            if (name === "other") assert.equal((await send(home, "lock-sources", { id: reply.payload.sourceID })).status, "ok");
        }
        writeFileSync(at("app.tpl"), TEMPLATE);
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("help lists inject", async () => {
        const result = await cli(["help"]);
        assert.match(result.stdout, /^  inject /m);
    });

    describe("placeholders", () => {
        test("only {{ bcup://... }}, with their lines; other braces are left alone", async () => {
            const { findPlaceholders } = await injectModule();
            const found = findPlaceholders(TEMPLATE, "app.tpl");
            assert.deepEqual(
                found.map(({ reference, line }) => [reference, line]),
                [
                    ["bcup://work/Dev/My App/API_KEY", 2],
                    ["bcup://work/Dev/My%20App/API_KEY", 3],
                    ["bcup://work/Email/GitHub/password", 4],
                    ["bcup://work/Dev/My App/KEY", 7],
                    ["bcup://work/Dev/My App/QUOTED", 8]
                ]
            );
            assert.deepEqual(findPlaceholders("{{ .Values.x }} ${{ a }} {{bcup}} plain bcup://x/y/z", "t"), []);
        });

        test("a broken reference names the template line", async () => {
            const { findPlaceholders } = await injectModule();
            assert.throws(
                () => findPlaceholders("ok\n\nx: {{ bcup://App/password }}\n", "my.tpl"),
                (err) => err.code === "usage" && /my\.tpl:3\b/.test(err.message)
            );
        });
    });

    describe("into a file", () => {
        test("fills the template; everything else stays byte for byte", async () => {
            const result = await cli(["inject", "--input", "app.tpl", "--output", "app.yaml"]);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(readFileSync(at("app.yaml"), "utf8"), FILLED);
            assert.equal(result.stdout.trim(), `Wrote ${at("app.yaml")}`);
            assert.match(result.stderr, /plain text/);
            assertNoSecret(result.stdout + result.stderr, "the output");
        });

        test("the file is readable by the owner only (0600)", { skip: !posix && "POSIX modes" }, async () => {
            assert.equal(statSync(at("app.yaml")).mode & 0o777, 0o600);
        });

        test("--json: the file and the number of placeholders, no values", async () => {
            const result = await cli(["inject", "-i", "app.tpl", "-o", "app-json.yaml", "--json"]);
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(JSON.parse(result.stdout), { version: 1, output: at("app-json.yaml"), references: 5 });
        });

        test("an existing file is refused (exit 1) and left alone; --force replaces it", async () => {
            writeFileSync(at("keep.yaml"), "keep me");
            const refused = await cli(["inject", "-i", "app.tpl", "-o", "keep.yaml"]);
            assert.equal(refused.code, 1);
            assert.equal(readFileSync(at("keep.yaml"), "utf8"), "keep me");
            const forced = await cli(["inject", "-i", "app.tpl", "-o", "keep.yaml", "--force"]);
            assert.equal(forced.code, 0, forced.stderr);
            assert.equal(readFileSync(at("keep.yaml"), "utf8"), FILLED);
        });

        test("never writes through a symlink", { skip: !posix && "symlinks need rights on Windows" }, async () => {
            writeFileSync(at("victim.txt"), "victim");
            symlinkSync(at("victim.txt"), at("link.yaml"));
            const result = await cli(["inject", "-i", "app.tpl", "-o", "link.yaml", "--force"]);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(readFileSync(at("victim.txt"), "utf8"), "victim");
        });

        test("a template without placeholders is copied, without asking the daemon", async () => {
            writeFileSync(at("plain.tpl"), "a: {{ b }}\n");
            const result = await cli(["inject", "-i", "plain.tpl", "-o", "plain.out", "--json"]);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(JSON.parse(result.stdout).references, 0);
            assert.equal(readFileSync(at("plain.out"), "utf8"), "a: {{ b }}\n");
        });
    });

    describe("to stdout", () => {
        test("--output - prints the filled template and nothing else", async () => {
            const result = await cli(["inject", "-i", "app.tpl", "--output", "-"]);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(result.stdout, FILLED);
        });

        test("--output - with --json is a usage error", async () => {
            const result = await cli(["inject", "-i", "app.tpl", "--output", "-", "--json"]);
            assert.equal(result.code, 2);
        });
    });

    describe("failures write nothing", () => {
        test("a missing field (3), a locked vault (4), a broken reference (2)", async () => {
            const cases = [
                ["missing.tpl", "x: {{ bcup://work/Dev/My App/NOPE }}\ny: {{ bcup://work/Dev/My App/API_KEY }}\n", 3],
                ["locked.tpl", "x: {{ bcup://other/Email/GitHub/password }}\n", 4],
                ["broken.tpl", "x: {{ bcup://work/Dev/%zz/API_KEY }}\n", 2]
            ];
            for (const [name, text, code] of cases) {
                writeFileSync(at(name), text);
                const out = `${name}.out`;
                const result = await cli(["inject", "-i", name, "-o", out]);
                assert.equal(result.code, code, `${name}: ${result.stderr}`);
                assert.ok(!existsSync(at(out)), `${name}: a file was written`);
                assertNoSecret(result.stdout + result.stderr, name);
                const piped = await cli(["inject", "-i", name, "-o", "-"]);
                assert.equal(piped.code, code);
                assert.equal(piped.stdout, "", `${name}: something was printed`);
            }
        });

        test("usage: no --input, no --output, the template as its output, a template over 10 MiB", async () => {
            writeFileSync(at("big.tpl"), Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
            for (const args of [
                ["-o", "x.out"],
                ["-i", "app.tpl"],
                ["-i", "app.tpl", "-o", "app.tpl", "--force"],
                ["-i", "app.tpl", "-o", path.join(home.home, ".", "app.tpl"), "--force"],
                ["-i", "big.tpl", "-o", "big.out"]
            ]) {
                const result = await cli(["inject", ...args]);
                assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
            }
            assert.equal(readFileSync(at("app.tpl"), "utf8"), TEMPLATE, "the template was changed");
        });

        test("a missing template: exit 3", async () => {
            const result = await cli(["inject", "-i", "nope.tpl", "-o", "nope.out"]);
            assert.equal(result.code, 3);
        });
    });
});
