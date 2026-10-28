// The command line, step 3e (C-058): ssh add, loading an SSH key entry into ssh-agent
// (upstream #15).
//
// What 3e promises:
// - ssh add <entry> [--lifetime <seconds>] [--confirm]: the entry's privateKey goes to
//   `ssh-add -` on stdin, never as an argument and never into a file. --lifetime is
//   passed as -t (1 to 86400, default 3600: a key does not outlive the session by
//   much); --confirm as -c (the agent asks before each use).
// - No privateKey: exit 3. No agent (SSH_AUTH_SOCK unset, POSIX): exit 1. No ssh-add:
//   exit 1. ssh-add failing: exit 1 with its message. A locked vault: exit 4.
// - Nothing printed holds the key, and no process has it in its arguments or
//   environment.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeFixtureVault, runCli, send, startDaemon, useTempHome, waitFor } from "./helpers.mjs";

const home = useTempHome();

const PASSWORD = "ssh test password";
const WORK = path.join(home.home, "work.bcup");
const posix = process.platform !== "win32";
const has = (tool) => posix && spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0;
const realAgent = has("ssh-agent") && has("ssh-keygen") && has("ssh-add");

const cli = (args, options = {}) => runCli(args, { ...home.env, ...(options.env ?? {}) }, { cwd: home.home, ...options });

function ok(result, label = "") {
    assert.equal(result.code, 0, `${label} exit ${result.code}: ${result.stdout}${result.stderr}`);
    return result;
}

/** A real ed25519 key pair from ssh-keygen when there is one, else a stand-in for the fake ssh-add */
function makeKey(dir) {
    const file = path.join(dir, "id_test");
    if (has("ssh-keygen")) {
        const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "bcup-test", "-f", file]);
        if (made.status === 0) {
            return { privateKey: readFileSync(file, "utf8"), publicKey: readFileSync(`${file}.pub`, "utf8").trim(), real: true };
        }
    }
    return {
        privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nc3RhbmQtaW4ga2V5IGZvciB0ZXN0cw==\n-----END OPENSSH PRIVATE KEY-----\n",
        publicKey: "ssh-ed25519 AAAAstandin bcup-test",
        real: false
    };
}

/** A fake ssh-add on PATH: logs its arguments, keeps stdin, exits with $FAKE_SSH_EXIT after $FAKE_SSH_SLEEP s */
function fakeSshAdd() {
    const dir = mkdtempSync(path.join(tmpdir(), "bcup-ssh-"));
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
        path.join(bin, "ssh-add"),
        [
            "#!/bin/sh",
            'printf "%s\\n" "$*" > "$FAKE_SSH_DIR/argv"',
            'cat > "$FAKE_SSH_DIR/stdin"',
            'sleep "${FAKE_SSH_SLEEP:-0}"',
            'if [ "${FAKE_SSH_EXIT:-0}" != 0 ]; then echo "Error loading key \\"(stdin)\\": invalid format" >&2; exit "$FAKE_SSH_EXIT"; fi',
            'echo "Identity added: (stdin) (bcup-test)" >&2'
        ].join("\n") + "\n"
    );
    chmodSync(path.join(bin, "ssh-add"), 0o755);
    return {
        env: { FAKE_SSH_DIR: dir, SSH_AUTH_SOCK: path.join(dir, "agent.sock"), PATH: `${bin}${path.delimiter}${process.env.PATH}` },
        argv: () => readFileSync(path.join(dir, "argv"), "utf8").trim().split(/\s+/),
        stdin: () => readFileSync(path.join(dir, "stdin"), "utf8"),
        reset: () => rmSync(path.join(dir, "argv"), { force: true }),
        cleanup: () => rmSync(dir, { recursive: true, force: true })
    };
}

/** Linux: every readable /proc/<pid>/{cmdline,environ} holding the needle */
function processesContaining(needle) {
    const hits = [];
    for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
        for (const file of ["cmdline", "environ"]) {
            try {
                if (readFileSync(`/proc/${pid}/${file}`, "latin1").includes(needle)) hits.push(`${pid}/${file}`);
            } catch {
                // gone, or not ours
            }
        }
    }
    return hits;
}

describe("ssh add (3e)", () => {
    let daemon;
    let key;
    let keyDir;

    before(async () => {
        keyDir = mkdtempSync(path.join(tmpdir(), "bcup-sshkey-"));
        key = makeKey(keyDir);
        await makeFixtureVault(WORK, PASSWORD, (vault) => {
            const keys = vault.createGroup("Keys");
            keys.createEntry("Deploy")
                .setAttribute("BC_ENTRY_FACADE_TYPE", "ssh_key")
                .setProperty("privateKey", key.privateKey)
                .setProperty("publicKey", key.publicKey);
            return {};
        });
        daemon = await startDaemon(home);
        const reply = await send(home, "add-vault", { initialise: false, masterPassword: PASSWORD, name: "work", path: WORK, type: "file" });
        assert.equal(reply.status, "ok", reply.error);
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
        rmSync(keyDir, { recursive: true, force: true });
    });

    test("help lists ssh add", async () => {
        assert.match(ok(await cli(["help"])).stdout, /^  ssh add /m);
    });

    describe("with a fake ssh-add", { skip: !posix && "the fake is a shell script" }, () => {
        let fake;
        before(() => (fake = fakeSshAdd()));
        after(() => fake?.cleanup());

        test("the key goes to `ssh-add -` on stdin with -t 3600; nothing printed holds it", async () => {
            const result = ok(await cli(["ssh", "add", "Keys/Deploy"], { env: fake.env }));
            const argv = fake.argv();
            assert.ok(argv.includes("-"), `argv: ${argv}`);
            assert.deepEqual(argv.slice(argv.indexOf("-t"), argv.indexOf("-t") + 2), ["-t", "3600"]);
            assert.ok(!argv.includes("-c"));
            assert.equal(fake.stdin().trimEnd(), key.privateKey.trimEnd());
            assert.ok(fake.stdin().endsWith("\n"), "ssh-add needs the final newline");
            assert.ok(!result.stdout.includes("PRIVATE KEY") && !result.stderr.includes("PRIVATE KEY"));
        });

        test("--lifetime and --confirm become -t and -c; --json reports both (B-330)", async () => {
            const result = ok(await cli(["ssh", "add", "Keys/Deploy", "--lifetime", "600", "--confirm", "--json"], { env: fake.env }));
            const argv = fake.argv();
            assert.deepEqual(argv.slice(argv.indexOf("-t"), argv.indexOf("-t") + 2), ["-t", "600"]);
            assert.ok(argv.includes("-c"));
            const out = JSON.parse(result.stdout);
            assert.equal(out.version, 1);
            assert.equal(out.entry.title, "Deploy");
            assert.equal(out.lifetime, 600);
            assert.equal(out.confirm, true);
            assert.ok(!result.stdout.includes("PRIVATE KEY"));
        });

        test("--lifetime must be 1 to 86400 seconds", async () => {
            for (const value of ["0", "86401", "abc", "1h"]) {
                fake.reset();
                const result = await cli(["ssh", "add", "Keys/Deploy", "--lifetime", value], { env: fake.env });
                assert.equal(result.code, 2, value);
                assert.match(result.stderr, /--lifetime/);
                assert.equal(existsSync(path.join(fake.env.FAKE_SSH_DIR, "argv")), false, "ssh-add ran");
            }
        });

        test("no process holds the key while ssh-add runs", { skip: process.platform !== "linux" && "/proc" }, async () => {
            const line = key.privateKey.split("\n")[1];
            const running = cli(["ssh", "add", "Keys/Deploy"], { env: { ...fake.env, FAKE_SSH_SLEEP: "2" } });
            await waitFor(async () => existsSync(path.join(fake.env.FAKE_SSH_DIR, "argv")), 10000, "ssh-add to start");
            assert.deepEqual(processesContaining(line), [], "a process has the key in its arguments or environment");
            ok(await running);
        });

        test("ssh-add failing: exit 1 with its message", async () => {
            const result = await cli(["ssh", "add", "Keys/Deploy"], { env: { ...fake.env, FAKE_SSH_EXIT: "1" } });
            assert.equal(result.code, 1);
            assert.match(result.stderr, /invalid format/);
        });

        test("no agent (SSH_AUTH_SOCK unset): exit 1, ssh-add not run", async () => {
            fake.reset();
            const { SSH_AUTH_SOCK, ...env } = fake.env;
            const result = await runCli(["ssh", "add", "Keys/Deploy"], { ...home.env, ...env }, { cwd: home.home });
            assert.equal(result.code, 1);
            assert.match(result.stderr, /ssh-agent/);
            assert.equal(existsSync(path.join(fake.env.FAKE_SSH_DIR, "argv")), false);
        });

        test("no ssh-add on PATH: exit 1", async () => {
            const empty = mkdtempSync(path.join(tmpdir(), "bcup-nopath-"));
            try {
                const result = await cli(["ssh", "add", "Keys/Deploy"], { env: { ...fake.env, PATH: empty } });
                assert.equal(result.code, 1);
                assert.match(result.stderr, /ssh-add/);
            } finally {
                rmSync(empty, { recursive: true, force: true });
            }
        });

        test("an entry without a private key: exit 3, ssh-add not run", async () => {
            fake.reset();
            const result = await cli(["ssh", "add", "Email/GitHub"], { env: fake.env });
            assert.equal(result.code, 3);
            assert.match(result.stderr, /privateKey|private key/i);
            assert.equal(existsSync(path.join(fake.env.FAKE_SSH_DIR, "argv")), false);
        });
    });

    test("a real ssh-agent holds the key afterwards", { skip: !realAgent && "needs ssh-agent, ssh-keygen and ssh-add" }, async () => {
        const dir = mkdtempSync(path.join(tmpdir(), "bcup-agent-"));
        const sock = path.join(dir, "agent.sock");
        const agent = spawn("ssh-agent", ["-D", "-a", sock], { stdio: "ignore" });
        try {
            await waitFor(async () => existsSync(sock), 5000, "ssh-agent socket");
            ok(await cli(["ssh", "add", "Keys/Deploy", "--lifetime", "120"], { env: { SSH_AUTH_SOCK: sock } }));
            const listed = spawnSync("ssh-add", ["-L"], { env: { ...process.env, SSH_AUTH_SOCK: sock }, encoding: "utf8" });
            assert.equal(listed.status, 0, listed.stderr);
            const [type, body] = key.publicKey.split(/\s+/);
            assert.ok(listed.stdout.includes(`${type} ${body}`), `agent lacks the key: ${listed.stdout}`);
        } finally {
            agent.kill();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("a locked vault: exit 4", async () => {
        // The fake ssh-add on POSIX, so this does not depend on OpenSSH being installed
        const fake = posix ? fakeSshAdd() : null;
        try {
            ok(await cli(["lock", "work"]));
            const result = await cli(["ssh", "add", "Keys/Deploy"], { env: fake?.env ?? {} });
            assert.equal(result.code, 4, result.stderr);
        } finally {
            fake?.cleanup();
        }
    });
});
