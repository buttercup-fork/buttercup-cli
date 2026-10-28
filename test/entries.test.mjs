// The command line, step 3b (C-058): get, copy, otp, search, generate.
//
// What 3b promises:
// - get <path> [--field f] prints one field of one entry (password by default) and
//   nothing else; the daemon sends only that field. --field takes password, username,
//   url, notes or the exact name of any other property. A missing field: exit 3.
// - An entry is named "Vault/Group/.../Title" (vault part optional with one vault), or
//   by --id <entry id> (never both). No match: exit 3; several: exit 5 with their ids.
//   A locked vault: exit 4.
// - copy <path> puts the field on the clipboard and never prints it. After
//   --clear-after seconds (default 30) the clipboard is cleared, only if it still holds
//   that value. The value (and its hash) never appear in any process's arguments or
//   environment. No clipboard tool: exit 1, nothing printed.
// - otp <path> prints the current TOTP code. The daemon computes it: the OTP secret
//   never leaves the daemon. Several OTP fields: exit 5 naming them, --field picks one.
//   HOTP is refused (exit 1): counting would change the vault.
// - search <term...> looks at title, username and URL only (never passwords or notes),
//   case-insensitive, every term must match, outside Trash, across unlocked vaults;
//   locked vaults are listed as skipped. No match is not an error (exit 0, no results).
// - generate [--length n] [--no-symbols] needs no daemon and starts none. Length 8 to
//   1024 (default 32); each password has an upper, a lower, a digit (and a symbol).
// - Every command takes --json: { version: 1, ... }.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeFixtureVault, readDaemonFile, runCli, send, startDaemon, useTempHome, waitFor } from "./helpers.mjs";

const home = useTempHome();

const PASSWORD = "entries test password";
const PASSWORD_IN = `${PASSWORD}\n`;
const WORK = path.join(home.home, "work.bcup");
const HOMEVAULT = path.join(home.home, "home.bcup");

const GITHUB_OTP_SECRET = "JBSWY3DPEHPK3PXP";
const BACKUP_OTP_SECRET = "GEZDGNBVGY3TQOJQ";
const PIN = "fixture-pin-4417";

const cli = (args, options = {}) =>
    runCli(args, { ...home.env, ...(options.env ?? {}) }, { cwd: home.home, ...options });

function json(result) {
    try {
        return JSON.parse(result.stdout);
    } catch {
        assert.fail(`not JSON (exit ${result.code}): ${result.stdout}${result.stderr}`);
    }
}

/** RFC 4648 base32 */
function base32(text) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    for (const char of text.replace(/=+$/, "")) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
    const bytes = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
    return Buffer.from(bytes);
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s), written here so the test does not share the cli's library */
function totp(secret, at = Date.now()) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
    const mac = createHmac("sha1", base32(secret)).update(counter).digest();
    const offset = mac[mac.length - 1] & 0xf;
    return ((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
}

/** The codes of the window before, now and after: the clock may tick between cli and test */
const nearCodes = (secret) => [-30000, 0, 30000].map((shift) => totp(secret, Date.now() + shift));

function extend(vault) {
    const general = vault.getGroups().find((group) => group.getTitle() === "General");
    const twinA = general.createEntry("Twin").setProperty("username", "twin-a");
    const twinB = general.createEntry("Twin").setProperty("username", "twin-b");
    general.createEntry("Plain").setProperty("username", "plain").setProperty("password", "plain-pass").setProperty("PIN", PIN);
    general
        .createEntry("TwoOTP")
        .setProperty("otp", `otpauth://totp/A:a?secret=${GITHUB_OTP_SECRET}&issuer=A`)
        .setProperty("backup otp", `otpauth://totp/B:b?secret=${BACKUP_OTP_SECRET}&issuer=B`);
    general.createEntry("Counter").setProperty("otp", `otpauth://hotp/C:c?secret=${BACKUP_OTP_SECRET}&counter=0&issuer=C`);
    // Core refuses to create inside Trash: create, then move there
    general
        .createEntry("Old GitHub")
        .setProperty("username", "octo-old")
        .setProperty("URL", "https://github.com")
        .moveToGroup(vault.getTrashGroup());
    return { twinIDs: [twinA.id, twinB.id] };
}

/** Fake clipboard tools on PATH (xclip, wl-copy/wl-paste, pbcopy/pbpaste) that keep the clipboard in a file */
function fakeClipboard() {
    const dir = mkdtempSync(path.join(tmpdir(), "bcup-clip-"));
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    const log = 'printf "%s\\n" "$0 $*" >> "$CLIP_DIR/argv.log"\n';
    const write = 'cat > "$CLIP_DIR/clip"\n';
    const read = 'cat "$CLIP_DIR/clip" 2>/dev/null\n';
    const scripts = {
        xclip: `case " $* " in *" -o "*) ${read.trim()} ;; *) ${write.trim()} ;; esac\n`,
        "wl-copy": write,
        "wl-paste": read,
        pbcopy: write,
        pbpaste: read
    };
    for (const [name, body] of Object.entries(scripts)) {
        const file = path.join(bin, name);
        writeFileSync(file, `#!/bin/sh\n${log}${body}`);
        chmodSync(file, 0o755);
    }
    return {
        dir,
        env: { CLIP_DIR: dir, DISPLAY: ":99", PATH: `${bin}${path.delimiter}${process.env.PATH}` },
        read: () => (existsSync(path.join(dir, "clip")) ? readFileSync(path.join(dir, "clip"), "utf8") : null),
        write: (value) => writeFileSync(path.join(dir, "clip"), value),
        argvLog: () => (existsSync(path.join(dir, "argv.log")) ? readFileSync(path.join(dir, "argv.log"), "utf8") : ""),
        cleanup: () => rmSync(dir, { recursive: true, force: true })
    };
}

/** Linux: every readable /proc/<pid>/{cmdline,environ} that contains one of the needles */
function processesContaining(needles) {
    const hits = [];
    for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
        for (const file of ["cmdline", "environ"]) {
            try {
                const text = readFileSync(`/proc/${pid}/${file}`, "latin1");
                for (const needle of needles) if (text.includes(needle)) hits.push(`${pid}/${file}`);
            } catch {
                // gone, or not ours
            }
        }
    }
    return hits;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const posixOnly = process.platform === "win32" ? "fake clipboard tools are shell scripts" : false;

describe("entries (3b)", () => {
    let daemon;
    let fixture;
    let workID;

    before(async () => {
        fixture = await makeFixtureVault(WORK, PASSWORD, extend);
        daemon = await startDaemon(home);
        const reply = await send(home, "add-vault", { initialise: false, masterPassword: PASSWORD, name: "work", path: WORK, type: "file" });
        assert.equal(reply.status, "ok", reply.error);
        workID = reply.payload.sourceID;
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("help lists the 3b commands", async () => {
        const result = await cli(["help"]);
        assert.equal(result.code, 0, result.stderr);
        for (const command of ["get", "copy", "otp", "search", "generate"]) {
            assert.match(result.stdout, new RegExp(`^  ${command} `, "m"), `help lacks "${command}"`);
        }
    });

    describe("get", () => {
        test("prints the password and nothing else", async () => {
            const result = await cli(["get", "work/Email/GitHub"]);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(result.stdout, `${fixture.secrets.password}\n`);
            const short = await cli(["get", "Email/GitHub"]);
            assert.equal(short.stdout, `${fixture.secrets.password}\n`, "vault part left out with one vault");
        });

        test("--field username, url, notes and a custom property", async () => {
            const expected = { username: "octo", url: "https://github.com", notes: fixture.secrets.notes };
            for (const [field, value] of Object.entries(expected)) {
                const result = await cli(["get", "Email/GitHub", "--field", field]);
                assert.equal(result.code, 0, result.stderr);
                assert.equal(result.stdout, `${value}\n`, field);
            }
            const pin = await cli(["get", "General/Plain", "--field", "PIN"]);
            assert.equal(pin.stdout, `${PIN}\n`);
        });

        test("--json carries the vault, the entry, the field and its value", async () => {
            const result = await cli(["get", "Email/GitHub", "--field", "username", "--json"]);
            assert.equal(result.code, 0, result.stderr);
            assert.deepEqual(json(result), {
                version: 1,
                vault: { id: workID, name: "work" },
                entry: { id: fixture.githubID, title: "GitHub" },
                field: "username",
                value: "octo"
            });
        });

        test("--id names the entry; --id together with a path is a usage error", async () => {
            const result = await cli(["get", "--id", fixture.githubID]);
            assert.equal(result.code, 0, result.stderr);
            assert.equal(result.stdout, `${fixture.secrets.password}\n`);
            assert.equal((await cli(["get", "Email/GitHub", "--id", fixture.githubID])).code, 2);
            assert.equal((await cli(["get"])).code, 2);
            assert.equal((await cli(["get", "--id", "00000000-0000-0000-0000-000000000000"])).code, 3);
        });

        test("a missing entry, group or field: exit 3", async () => {
            for (const args of [["get", "Email/Nope"], ["get", "Nope/GitHub"], ["get", "Email/GitHub", "--field", "nope"]]) {
                const result = await cli(args);
                assert.equal(result.code, 3, `bcup ${args.join(" ")}: ${result.stderr}`);
                assert.equal(result.stdout, "");
            }
        });

        test("a path with no group is a usage error (entries live in groups)", async () => {
            for (const target of ["work/GitHub", "work"]) {
                const result = await cli(["get", target]);
                assert.equal(result.code, 2, target);
                assert.match(result.stderr, /needs a group/, target);
            }
        });

        test("two entries with the same title: exit 5, listing both ids", async () => {
            const result = await cli(["get", "General/Twin"]);
            assert.equal(result.code, 5);
            for (const id of fixture.twinIDs) assert.ok(result.stderr.includes(id), `no ${id} in: ${result.stderr}`);
            const byID = await cli(["get", "--id", fixture.twinIDs[1], "--field", "username"]);
            assert.equal(byID.stdout, "twin-b\n");
        });

        test("the daemon sends only the field asked for", async () => {
            const reply = await send(home, "get-field", { id: workID, path: ["Email", "GitHub"], field: "username" });
            assert.equal(reply.status, "ok", reply.error);
            assert.equal(reply.payload.value, "octo");
            const raw = JSON.stringify(reply);
            for (const [name, value] of Object.entries(fixture.secrets)) assert.ok(!raw.includes(value), `get-field sent the ${name}`);
        });
    });

    describe("otp", () => {
        test("prints the current code, computed in the daemon", async () => {
            const result = await cli(["otp", "Email/GitHub"]);
            assert.equal(result.code, 0, result.stderr);
            assert.match(result.stdout, /^\d{6}\n$/);
            assert.ok(nearCodes(GITHUB_OTP_SECRET).includes(result.stdout.trim()), `unexpected code ${result.stdout}`);
        });

        test("--json: code, period and seconds left", async () => {
            const out = json(await cli(["otp", "Email/GitHub", "--json"]));
            assert.equal(out.version, 1);
            assert.equal(out.entry.id, fixture.githubID);
            assert.equal(out.field, "otp");
            assert.equal(out.period, 30);
            assert.ok(out.remaining >= 1 && out.remaining <= 30, `remaining ${out.remaining}`);
            assert.ok(nearCodes(GITHUB_OTP_SECRET).includes(out.code));
        });

        test("the OTP secret never leaves the daemon", async () => {
            const reply = await send(home, "get-otp", { id: workID, path: ["Email", "GitHub"] });
            assert.equal(reply.status, "ok", reply.error);
            const raw = JSON.stringify(reply);
            assert.ok(!raw.includes(GITHUB_OTP_SECRET), "get-otp sent the OTP secret");
            assert.ok(!raw.includes("otpauth://"), "get-otp sent the OTP URI");
            assert.ok(!raw.includes(fixture.secrets.password));
        });

        test("several OTP fields: exit 5 naming them; --field picks one", async () => {
            const result = await cli(["otp", "General/TwoOTP"]);
            assert.equal(result.code, 5);
            assert.match(result.stderr, /backup otp/);
            const picked = await cli(["otp", "General/TwoOTP", "--field", "backup otp"]);
            assert.equal(picked.code, 0, picked.stderr);
            assert.ok(nearCodes(BACKUP_OTP_SECRET).includes(picked.stdout.trim()));
        });

        test("no OTP field: exit 3; a field that is not an OTP URI: exit 1", async () => {
            assert.equal((await cli(["otp", "General/Plain"])).code, 3);
            const notOTP = await cli(["otp", "General/Plain", "--field", "PIN"]);
            assert.equal(notOTP.code, 1);
            assert.ok(!notOTP.stdout.includes(PIN) && !notOTP.stderr.includes(PIN), "printed the field it refused");
        });

        test("HOTP is refused (counting would change the vault)", async () => {
            const result = await cli(["otp", "General/Counter"]);
            assert.equal(result.code, 1);
            assert.match(result.stderr, /HOTP/);
        });
    });

    describe("copy", { skip: posixOnly }, () => {
        let clip;
        before(() => (clip = fakeClipboard()));
        after(() => clip?.cleanup());

        test("copies the password, prints no secret", async () => {
            const result = await cli(["copy", "Email/GitHub", "--json"], { env: clip.env });
            assert.equal(result.code, 0, result.stderr);
            assert.equal(clip.read(), fixture.secrets.password);
            const out = json(result);
            assert.equal(out.copied, true);
            assert.equal(out.field, "password");
            assert.equal(out.clearAfter, 30);
            assert.ok(!result.stdout.includes(fixture.secrets.password) && !result.stderr.includes(fixture.secrets.password));
        });

        test("clears the clipboard after --clear-after, and no process ever holds the value", async () => {
            const value = fixture.secrets.password;
            const hash = createHash("sha256").update(value).digest("hex");
            const result = await cli(["copy", "Email/GitHub", "--clear-after", "2"], { env: clip.env });
            assert.equal(result.code, 0, result.stderr);
            assert.equal(clip.read(), value);
            assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value));
            if (process.platform === "linux") {
                assert.deepEqual(processesContaining([value, hash]), [], "a process has the value in its arguments or environment");
            }
            await waitFor(async () => clip.read() === "", 8000, "the clipboard to be cleared");
            assert.ok(!clip.argvLog().includes(value), "a clipboard tool got the value as an argument");
        });

        test("leaves the clipboard alone when it no longer holds our value", async () => {
            const result = await cli(["copy", "Email/GitHub", "--field", "username", "--clear-after", "1"], { env: clip.env });
            assert.equal(result.code, 0, result.stderr);
            assert.equal(clip.read(), "octo");
            clip.write("something the user copied");
            await sleep(3000);
            assert.equal(clip.read(), "something the user copied");
        });

        test("Wayland: wl-copy", async () => {
            const env = { ...clip.env, DISPLAY: "", WAYLAND_DISPLAY: "wayland-0" };
            clip.write("");
            const result = await cli(["copy", "General/Plain", "--clear-after", "1"], { env });
            assert.equal(result.code, 0, result.stderr);
            assert.equal(clip.read(), "plain-pass");
            assert.match(clip.argvLog(), /wl-copy/);
        });

        test("--clear-after must be 1 to 600 seconds", async () => {
            for (const value of ["0", "601", "abc"]) {
                const result = await cli(["copy", "Email/GitHub", "--clear-after", value], { env: clip.env });
                assert.equal(result.code, 2, value);
                assert.match(result.stderr, /--clear-after/, value);
            }
        });

        test("no clipboard tool: exit 1, nothing printed", async () => {
            const empty = mkdtempSync(path.join(tmpdir(), "bcup-nopath-"));
            try {
                const result = await cli(["copy", "Email/GitHub"], { env: { PATH: empty, DISPLAY: ":99" } });
                assert.equal(result.code, 1);
                assert.match(result.stderr, /clipboard/i);
                assert.ok(!result.stdout.includes(fixture.secrets.password) && !result.stderr.includes(fixture.secrets.password));
            } finally {
                rmSync(empty, { recursive: true, force: true });
            }
        });
    });

    describe("search", () => {
        test("finds by title, username or URL, case-insensitive, all terms must match", async () => {
            const byTitle = json(await cli(["search", "GITHUB", "--json"]));
            assert.equal(byTitle.version, 1);
            assert.deepEqual(byTitle.results.map((result) => result.path), ["work/Email/GitHub"]);
            assert.deepEqual(byTitle.results[0].entry, { id: fixture.githubID, title: "GitHub", type: "login", username: "octo", url: "https://github.com" });
            assert.deepEqual(json(await cli(["search", "octo", "--json"])).results.map((r) => r.path), ["work/Email/GitHub"]);
            assert.deepEqual(json(await cli(["search", "github.com", "--json"])).results.map((r) => r.path), ["work/Email/GitHub"]);
            assert.deepEqual(json(await cli(["search", "git", "octo", "--json"])).results.length, 1);
            assert.deepEqual(json(await cli(["search", "git", "twin", "--json"])).results, []);
            const text = await cli(["search", "twin"]);
            assert.equal(text.code, 0, text.stderr);
            assert.equal(text.stdout.split("\n").filter((line) => line.includes("work/General/Twin")).length, 2);
        });

        test("never matches or prints passwords, notes, OTP or other fields; skips Trash", async () => {
            for (const term of [fixture.secrets.password, "9XK", GITHUB_OTP_SECRET, PIN, "plain-pass"]) {
                const result = await cli(["search", term, "--json"]);
                assert.equal(result.code, 0, result.stderr);
                assert.deepEqual(json(result).results, [], `search matched on "${term}"`);
            }
            const all = await cli(["search", "o", "--json"]);
            for (const [name, value] of Object.entries(fixture.secrets)) assert.ok(!all.stdout.includes(value), `search printed the ${name}`);
            assert.ok(!json(all).results.some((result) => result.entry.title === "Old GitHub"), "search looked in Trash");
        });

        test("no match is exit 0 with no results; no term is a usage error", async () => {
            const none = await cli(["search", "zzzz-nothing"]);
            assert.equal(none.code, 0, none.stderr);
            assert.equal((await cli(["search"])).code, 2);
        });

        test("searches every unlocked vault and reports locked ones as skipped", async () => {
            await makeFixtureVault(HOMEVAULT, PASSWORD);
            const add = await cli(["vault", "add", HOMEVAULT, "--name", "home", "--password-stdin"], { input: PASSWORD_IN });
            assert.equal(add.code, 0, add.stderr);
            const both = json(await cli(["search", "github", "--json"]));
            assert.deepEqual(both.results.map((result) => result.path).sort(), ["home/Email/GitHub", "work/Email/GitHub"]);
            assert.deepEqual(both.skipped, []);
            assert.equal((await cli(["lock", "home"])).code, 0);
            const one = json(await cli(["search", "github", "--json"]));
            assert.deepEqual(one.results.map((result) => result.path), ["work/Email/GitHub"]);
            assert.deepEqual(one.skipped.map((vault) => vault.name), ["home"]);
        });
    });

    describe("get on a locked vault", () => {
        test("exit 4", async () => {
            assert.equal((await cli(["lock", "work"])).code, 0);
            for (const args of [["get", "work/Email/GitHub"], ["otp", "work/Email/GitHub"]]) {
                const result = await cli(args);
                assert.equal(result.code, 4, `bcup ${args.join(" ")}: ${result.stderr}`);
            }
        });
    });
});

describe("generate (3b)", () => {
    const own = useTempHome();
    const gen = (args) => runCli(["generate", ...args], own.env, { cwd: own.home });
    after(() => own.cleanup());

    test("32 characters by default, with every class, and different each time", async () => {
        const seen = new Set();
        for (let i = 0; i < 20; i += 1) {
            const result = await gen([]);
            assert.equal(result.code, 0, result.stderr);
            const password = result.stdout.replace(/\n$/, "");
            assert.equal(password.length, 32);
            seen.add(password);
        }
        assert.equal(seen.size, 20);
    });

    test("--length; every password has an upper, a lower, a digit and a symbol", async () => {
        for (let i = 0; i < 25; i += 1) {
            const { version, password, length } = JSON.parse((await gen(["--length", "8", "--json"])).stdout);
            assert.equal(version, 1);
            assert.equal(length, 8);
            assert.equal(password.length, 8);
            for (const pattern of [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/]) assert.match(password, pattern);
            assert.doesNotMatch(password, /\s/);
        }
    });

    test("--no-symbols: letters and digits only", async () => {
        for (let i = 0; i < 10; i += 1) {
            const password = (await gen(["--no-symbols", "--length", "64"])).stdout.trim();
            assert.match(password, /^[A-Za-z0-9]{64}$/);
        }
    });

    test("a length outside 8 to 1024 is a usage error", async () => {
        for (const value of ["7", "1025", "abc", "-5"]) {
            const result = await gen(["--length", value]);
            assert.equal(result.code, 2, value);
            assert.match(result.stderr, /length/, value);
        }
        assert.equal((await gen(["--length", "1024"])).stdout.trim().length, 1024);
    });

    test("needs no daemon and starts none", async () => {
        const result = await gen([]);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(readDaemonFile(own), null);
    });
});
