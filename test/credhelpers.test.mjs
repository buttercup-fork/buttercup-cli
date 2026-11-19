// Credential helpers (B-805, C-098): docker-credential-bcup, git's credential helper and
// AWS credential_process.
//
// What B-805 promises:
// - The user names the entry for each docker registry (helpers.json, user-only), git
//   server (a ~/.gitconfig section) or AWS profile (a ~/.aws/config section); nothing is
//   matched by an entry's URL. bcup helper docker|git|aws checks the entry has a username
//   and a password (names only, no value) and prints the tool's config; bcup edits none
//   of the tools' files. Printed lines carry the entry id, never a title.
// - Helpers only read: git store/erase are ignored, docker store/erase are refused.
// - Helpers never prompt and never start the daemon; when it is not running or the
//   vault is locked they say so on stderr (docker: stdout, its protocol) without a value
//   or a title. git then gets no answer and goes on to its own prompt.
// - H1: the git and AWS lines name node and bcup by absolute path.
// - H2: helper requests do not restart the daemon's idle timer.
// - H3: AWS gets an Expiration 15 minutes ahead.
// - H4: a docker registry matches exactly (Docker Hub's names are one); lookalikes and
//   http:// do not match. H5: git answers only protocol https and the exact host (case
//   aside, port included); a username or password with a line break or NUL is refused.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ENTRY, ROOT, rawRequest, readDaemonFile, runCli, send, startDaemon, useTempHome, makeFixtureVault, waitFor, pidAlive } from "./helpers.mjs";

const execFileAsync = promisify(execFile);
const home = useTempHome();
const isWindows = process.platform === "win32";

const PASSWORD = "helper test password";
const WORK = path.join(home.home, "work.bcup");
const DOCKER_BIN = path.join(ROOT, "dist", "bin", "docker-credential-bcup.js");
const NOT_FOUND = "credentials not found in native keychain";

const SECRETS = {
    gitPassword: "helper-secret-git-6Hq",
    awsKey: "AKIAHELPERSECRET0001",
    awsSecret: "helper-secret-aws-2Wp",
    awsSession: "helper-secret-session-8Lt",
    dockerPassword: "helper-secret-docker-5Jn",
    newline: "helper-secret-newline-1Zr",
    hostile: "helper-secret-hostile-3Vy"
};
const HOSTILE_TITLE = "x’; touch canary; ‘y\u001b[31m";

const cli = (args, options = {}) => runCli(args, { ...home.env, ...(options.env ?? {}) }, { cwd: home.home, ...options });

function assertClean(text, label) {
    for (const value of Object.values(SECRETS)) assert.ok(!text.includes(value), `${label} shows a secret value`);
    assert.ok(!text.includes("touch canary"), `${label} shows a vault title`);
}

/** Run a program with stdin; resolves { code, stdout, stderr } */
function runWith(command, args, input, env) {
    return new Promise((resolve, reject) => {
        const proc = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], cwd: home.home });
        let stdout = "",
            stderr = "";
        proc.stdout.on("data", (chunk) => (stdout += chunk));
        proc.stderr.on("data", (chunk) => (stderr += chunk));
        proc.on("error", reject);
        const timer = setTimeout(() => {
            proc.kill();
            reject(new Error(`${command} ${args.join(" ")} timed out: ${stdout}${stderr}`));
        }, 20000);
        proc.on("exit", (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
        proc.stdin.on("error", () => {});
        proc.stdin.end(input);
    });
}

const docker = (action, input) => runWith(process.execPath, [DOCKER_BIN, action], input, home.env);

let helpersModule;
const helpers = async () => (helpersModule ??= await import(pathToFileURL(path.join(ROOT, "dist", "cli", "helpers.js")).href));

function extend(vault) {
    const tokens = vault.createGroup("Tokens");
    const git = tokens.createEntry("Git").setProperty("username", "octo-git").setProperty("password", SECRETS.gitPassword);
    const aws = tokens.createEntry("AWS").setProperty("username", SECRETS.awsKey).setProperty("password", SECRETS.awsSecret);
    const session = tokens
        .createEntry("AWSSession")
        .setProperty("username", SECRETS.awsKey)
        .setProperty("password", SECRETS.awsSecret)
        .setProperty("AWS_SESSION_TOKEN", SECRETS.awsSession);
    const dock = tokens.createEntry("Docker").setProperty("username", "octo-docker").setProperty("password", SECRETS.dockerPassword);
    const noUser = tokens.createEntry("NoUser").setProperty("password", "only a password");
    const newline = tokens.createEntry("Newline").setProperty("username", "octo").setProperty("password", `${SECRETS.newline}\nquit=1`);
    const hostile = vault.createGroup("Odd").createEntry(HOSTILE_TITLE).setProperty("username", "h").setProperty("password", SECRETS.hostile);
    return { gitID: git.id, awsID: aws.id, sessionID: session.id, dockerID: dock.id, noUserID: noUser.id, newlineID: newline.id, hostileID: hostile.id };
}

describe("credential helpers (B-805)", () => {
    let daemon;
    let ids;

    before(async () => {
        ids = await makeFixtureVault(WORK, PASSWORD, extend);
        daemon = await startDaemon(home);
        const reply = await send(home, "add-vault", { initialise: false, masterPassword: PASSWORD, name: "work", path: WORK, type: "file" });
        assert.equal(reply.status, "ok", reply.error);
    });

    after(async () => {
        await daemon?.stop();
        home.cleanup();
    });

    test("help lists the helper commands", async () => {
        const result = await cli(["help"]);
        for (const line of [/^  helper docker /m, /^  helper git /m, /^  helper aws /m, /^  helper list/m]) assert.match(result.stdout, line);
    });

    describe("matching (H4, H5)", () => {
        test("docker registries match exactly; Docker Hub's names are one; lookalikes and http do not match", async () => {
            const { normaliseRegistry } = await helpers();
            const cases = {
                "https://index.docker.io/v1/": "docker.io",
                "index.docker.io": "docker.io",
                "registry-1.docker.io": "docker.io",
                "docker.io": "docker.io",
                "Registry.Example.com": "registry.example.com",
                "registry.example.com:5000": "registry.example.com:5000",
                "https://registry.example.com/": "registry.example.com",
                "registry.example.com\n": "registry.example.com",
                "docker.io.evil.example": "docker.io.evil.example",
                "docker.io@evil.example": null,
                "user:pw@docker.io": null,
                "http://registry.example.com": null,
                "ftp://registry.example.com": null,
                "registry.example.com.": null,
                "registry example.com": null,
                "[::1]:5000": null,
                "": null
            };
            for (const [raw, expected] of Object.entries(cases)) assert.equal(normaliseRegistry(raw), expected, JSON.stringify(raw));
        });

        test("bcup helper git takes https://host[:port] only", async () => {
            const { gitHostOf } = await helpers();
            assert.equal(gitHostOf("https://Example.com"), "example.com");
            assert.equal(gitHostOf("https://example.com:8443/"), "example.com:8443");
            assert.equal(gitHostOf("https://example.com:443"), "example.com");
            for (const bad of ["http://example.com", "https://u@example.com", "https://example.com/org/repo", "https://example.com/?a=1", "example.com", "ssh://example.com"]) {
                assert.throws(() => gitHostOf(bad), (err) => err.code === "usage", bad);
            }
        });

        test("git: input parsing, and no answer with a line break or NUL in a value", async () => {
            const { parseGitInput, gitAnswer } = await helpers();
            const parsed = parseGitInput("protocol=https\r\nhost=example.com\npassword=a=b\n\nhost=evil.example\n");
            assert.equal(parsed.get("protocol"), "https");
            assert.equal(parsed.get("host"), "example.com");
            assert.equal(parsed.get("password"), "a=b");
            assert.equal(gitAnswer("u", "p"), "username=u\npassword=p\n");
            assert.equal(gitAnswer("u", "p", "1700000000"), "username=u\npassword=p\npassword_expiry_utc=1700000000\n");
            assert.equal(gitAnswer("u", "p", "soon"), "username=u\npassword=p\n");
            for (const [username, password] of [["u", "p\nquit=1"], ["u\nhost=evil", "p"], ["u", "p\r"], ["u", "p\0x"]]) {
                assert.equal(gitAnswer(username, password), null, JSON.stringify([username, password]));
            }
        });

        test("AWS: Version 1 and an Expiration 15 minutes ahead (H3)", async () => {
            const { awsAnswer, AWS_EXPIRY_MS } = await helpers();
            const now = Date.UTC(2026, 10, 19, 12, 0, 0);
            assert.equal(AWS_EXPIRY_MS, 15 * 60 * 1000);
            assert.deepEqual(JSON.parse(awsAnswer("K", "S", undefined, now)), { Version: 1, AccessKeyId: "K", SecretAccessKey: "S", Expiration: "2026-11-19T12:15:00.000Z" });
            assert.equal(JSON.parse(awsAnswer("K", "S", "T", now)).SessionToken, "T");
        });

        test("printed lines name node and bcup by absolute path, and refuse paths that need quoting (H1)", async () => {
            const { bcupCommand } = await helpers();
            const line = bcupCommand(true);
            assert.ok(line.startsWith(`'${isWindows ? process.execPath.replace(/\\/g, "/") : process.execPath}' '`), line);
            assert.match(line, /index\.js'$/);
            assert.ok(bcupCommand(false).startsWith(`"${process.execPath}" "`));
            const base = isWindows ? "C:\\tools\\" : "/tools/";
            for (const bad of [`${base}it's${isWindows ? "\\" : "/"}node`, `${base}"node`, `${base}no\nde`, "node"]) {
                assert.throws(() => bcupCommand(true, bad, `${base}index.js`), /cannot print a safe line/, JSON.stringify(bad));
            }
            assert.throws(() => bcupCommand(false, "node", `${base}index.js`), /cannot print a safe line/);
        });
    });

    describe("git", () => {
        let section;
        const gitEnv = () => ({
            ...home.env,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
            GCM_INTERACTIVE: "never",
            GIT_ASKPASS: "",
            SSH_ASKPASS: ""
        });
        const fill = (input) => runWith("git", ["credential", "fill"], input, gitEnv());

        test("bcup helper git prints a .gitconfig section with the entry id, no title and no value", async () => {
            const result = await cli(["helper", "git", "https://Example.com", "work/Tokens/Git"]);
            assert.equal(result.code, 0, result.stderr);
            assertClean(result.stdout + result.stderr, "helper git");
            section = result.stdout.trim();
            const lines = section.split("\n");
            assert.equal(lines[0], '[credential "https://example.com"]');
            assert.equal(lines[1], "\thelper =");
            assert.match(lines[2], new RegExp(`^\\thelper = "!'.+' '.+index\\.js' credential git --host example\\.com --id ${ids.gitID}"$`));
            const json = JSON.parse((await cli(["helper", "git", "https://example.com", "work/Tokens/Git", "--json"])).stdout);
            assert.equal(json.entry.id, ids.gitID);
            assert.equal(json.host, "example.com");
        });

        test("a hostile title is never printed: only the id", async () => {
            const result = await cli(["helper", "git", "https://example.com", "--id", ids.hostileID]);
            assert.equal(result.code, 0, result.stderr);
            assertClean(result.stdout + result.stderr, "helper git (hostile title)");
            assert.ok(result.stdout.includes(ids.hostileID));
        });

        test("an entry without a username: exit 3, naming the field, not the title", async () => {
            const result = await cli(["helper", "git", "https://example.com", "--id", ids.noUserID]);
            assert.equal(result.code, 3, result.stderr);
            assert.match(result.stderr, /no username/);
            assert.doesNotMatch(result.stderr, /NoUser/);
        });

        test("real git: git credential fill gets the entry, and an earlier helper is dropped by the empty line", async () => {
            // An earlier helper that would answer with something else: the reset must drop it
            const earlier = '[credential]\n\thelper = "!f() { echo username=other; echo password=wrong; }; f"\n';
            writeFileSync(path.join(home.home, ".gitconfig"), `${earlier}${section}\n`);
            const result = await fill("protocol=https\nhost=example.com\n\n");
            assert.equal(result.code, 0, result.stderr);
            const answer = Object.fromEntries(result.stdout.trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
            assert.equal(answer.username, "octo-git");
            assert.equal(answer.password, SECRETS.gitPassword);
            assertClean(result.stderr, "git stderr");
        });

        test("real git: another host gets nothing from bcup", async () => {
            const result = await fill("protocol=https\nhost=evil.example\n\n");
            assert.ok(!result.stdout.includes(SECRETS.gitPassword), result.stdout);
        });

        test("the helper answers only https and the exact host (port included)", async () => {
            const helper = (input, host = "example.com") =>
                cli(["credential", "git", "--host", host, "--id", ids.gitID, "get"], { input });
            const good = await helper("protocol=https\nhost=EXAMPLE.com\n\n");
            assert.equal(good.stdout, `username=octo-git\npassword=${SECRETS.gitPassword}\n`);
            for (const input of [
                "protocol=http\nhost=example.com\n\n",
                "protocol=https\nhost=example.com:8443\n\n",
                "protocol=https\nhost=example.com.evil.example\n\n",
                "protocol=https\nhost=evil.example\n\n",
                "host=example.com\n\n",
                ""
            ]) {
                const result = await helper(input);
                assert.equal(result.code, 0, input);
                assert.equal(result.stdout, "", JSON.stringify(input));
            }
            const withPort = await helper("protocol=https\nhost=example.com:8443\n\n", "example.com:8443");
            assert.match(withPort.stdout, /^username=octo-git\n/);
        });

        test("store, erase and unknown actions are ignored; a newline value is refused (H5)", async () => {
            for (const action of ["store", "erase", "capability", "other"]) {
                const result = await cli(["credential", "git", "--host", "example.com", "--id", ids.gitID, action], {
                    input: "protocol=https\nhost=example.com\nusername=x\npassword=y\n\n"
                });
                assert.equal(result.code, 0, action);
                assert.equal(result.stdout, "", action);
            }
            const result = await cli(["credential", "git", "--host", "example.com", "--id", ids.newlineID, "get"], { input: "protocol=https\nhost=example.com\n\n" });
            assert.equal(result.code, 0);
            assert.equal(result.stdout, "");
            assert.match(result.stderr, /line break/);
            assertClean(result.stderr, "newline refusal");
        });

        test("bad arguments: usage error, no answer", async () => {
            for (const args of [["--host", "example.com", "get"], ["--id", ids.gitID, "get"], ["--host", "Example.com", "--id", ids.gitID, "get"], ["--host", "example.com", "--id", "../x", "get"]]) {
                const result = await cli(["credential", "git", ...args], { input: "protocol=https\nhost=example.com\n\n" });
                assert.equal(result.code, 2, args.join(" "));
                assert.equal(result.stdout, "");
            }
        });
    });

    describe("AWS", () => {
        test("bcup helper aws prints a profile with credential_process by absolute path", async () => {
            const result = await cli(["helper", "aws", "work", "work/Tokens/AWS"]);
            assert.equal(result.code, 0, result.stderr);
            assertClean(result.stdout + result.stderr, "helper aws");
            const [header, line] = result.stdout.trim().split("\n");
            assert.equal(header, "[profile work]");
            assert.equal(line, `credential_process = "${process.execPath}" "${ENTRY}" credential aws --id ${ids.awsID}`);
            const dflt = await cli(["helper", "aws", "default", "work/Tokens/AWS"]);
            assert.match(dflt.stdout, /^\[default\]\n/);
            const bad = await cli(["helper", "aws", "a b", "work/Tokens/AWS"]);
            assert.equal(bad.code, 2);
        });

        test("the printed command, run as AWS would, prints the keys", async () => {
            const { stdout } = await execFileAsync(process.execPath, [ENTRY, "credential", "aws", "--id", ids.sessionID], { env: home.env });
            const answer = JSON.parse(stdout);
            assert.equal(answer.Version, 1);
            assert.equal(answer.AccessKeyId, SECRETS.awsKey);
            assert.equal(answer.SecretAccessKey, SECRETS.awsSecret);
            assert.equal(answer.SessionToken, SECRETS.awsSession);
            const ahead = Date.parse(answer.Expiration) - Date.now();
            assert.ok(ahead > 14 * 60 * 1000 && ahead <= 15 * 60 * 1000, `Expiration ${answer.Expiration}`);
            const plain = JSON.parse((await execFileAsync(process.execPath, [ENTRY, "credential", "aws", "--id", ids.awsID], { env: home.env })).stdout);
            assert.equal(plain.SessionToken, undefined);
        });

        test("an unknown entry: exit 1, stderr without values or titles", async () => {
            const result = await cli(["credential", "aws", "--id", "00000000-0000-4000-8000-000000000000"]);
            assert.equal(result.code, 1);
            assert.equal(result.stdout, "");
            assert.match(result.stderr, /not in an unlocked vault/);
            const noUser = await cli(["credential", "aws", "--id", ids.noUserID]);
            assert.equal(noUser.code, 1);
            assertClean(noUser.stderr, "aws missing field");
            assert.doesNotMatch(noUser.stderr, /NoUser/);
        });
    });

    describe("docker", () => {
        test("bcup helper docker maps a registry in a user-only helpers.json and prints credHelpers", async () => {
            const result = await cli(["helper", "docker", "registry.example.com", "work/Tokens/Docker"]);
            assert.equal(result.code, 0, result.stderr);
            assertClean(result.stdout + result.stderr, "helper docker");
            assert.deepEqual(JSON.parse(result.stdout), { credHelpers: { "registry.example.com": "bcup" } });
            assert.equal((await cli(["helper", "docker", "https://index.docker.io/", "work/Tokens/Docker"])).code, 0);
            const file = path.join(home.configDir, "helpers.json");
            const stored = JSON.parse(readFileSync(file, "utf8"));
            assert.deepEqual(stored, { version: 1, docker: { "docker.io": ids.dockerID, "registry.example.com": ids.dockerID } });
            if (!isWindows) assert.equal(statSync(file).mode & 0o777, 0o600);
            for (const bad of ["registry.example.com/team", "http://registry.example.com", "a b"]) {
                assert.equal((await cli(["helper", "docker", bad, "work/Tokens/Docker"])).code, 2, bad);
            }
            const list = JSON.parse((await cli(["helper", "list", "--json"])).stdout);
            assert.deepEqual(list.docker.map((item) => item.registry), ["docker.io", "registry.example.com"]);
        });

        test("get answers a mapped registry, Docker Hub by any of its names", async () => {
            for (const input of ["registry.example.com", "https://index.docker.io/v1/", "docker.io\n"]) {
                const result = await docker("get", input);
                assert.equal(result.code, 0, `${input}: ${result.stdout}`);
                assert.deepEqual(JSON.parse(result.stdout), { ServerURL: input.trim(), Username: "octo-docker", Secret: SECRETS.dockerPassword });
            }
        });

        test("get: an unmapped registry or a lookalike is docker's not-found (exit 1, stdout)", async () => {
            for (const input of ["other.example.com", "registry.example.com.evil.example", "docker.io@evil.example", "http://registry.example.com", ""]) {
                const result = await docker("get", input);
                assert.equal(result.code, 1, input);
                assert.equal(result.stdout.trim(), NOT_FOUND, input);
            }
        });

        test("store and erase are refused and change nothing; list is empty", async () => {
            const file = path.join(home.configDir, "helpers.json");
            const before = readFileSync(file, "utf8");
            const store = await docker("store", JSON.stringify({ ServerURL: "new.example.com", Username: "u", Secret: "s" }));
            assert.equal(store.code, 1);
            assert.match(store.stdout, /bcup entry add/);
            assert.equal((await docker("erase", "registry.example.com")).code, 1);
            assert.equal(readFileSync(file, "utf8"), before);
            const list = await docker("list", "");
            assert.equal(list.code, 0);
            assert.deepEqual(JSON.parse(list.stdout), {});
        });

        test("--remove stops serving a registry", async () => {
            const result = await cli(["helper", "docker", "registry.example.com", "--remove"]);
            assert.equal(result.code, 0, result.stderr);
            assert.equal((await docker("get", "registry.example.com")).stdout.trim(), NOT_FOUND);
        });

        test("a hand-edited helpers.json entry that is not a registry is ignored", async () => {
            const file = path.join(home.configDir, "helpers.json");
            const stored = JSON.parse(readFileSync(file, "utf8"));
            stored.docker["evil.example/path"] = ids.dockerID;
            stored.docker["x.example"] = "not an id!";
            writeFileSync(file, JSON.stringify(stored));
            assert.equal((await docker("get", "x.example")).stdout.trim(), NOT_FOUND);
        });
    });

    describe("locked, or no daemon", () => {
        test("a locked vault: no values, no title; git falls through, AWS and docker fail", async () => {
            const sources = (await send(home, "list-sources", { locked: true, unlocked: true })).payload.sources;
            assert.equal((await send(home, "lock-sources", { id: sources[0].id })).status, "ok");
            const git = await cli(["credential", "git", "--host", "example.com", "--id", ids.gitID, "get"], { input: "protocol=https\nhost=example.com\n\n" });
            assert.equal(git.code, 0);
            assert.equal(git.stdout, "");
            assert.match(git.stderr, /unlock/);
            const aws = await cli(["credential", "aws", "--id", ids.awsID]);
            assert.equal(aws.code, 1);
            const dock = await docker("get", "docker.io");
            assert.equal(dock.code, 1);
            assert.match(dock.stdout, /unlock/);
            for (const text of [git.stderr, aws.stderr, dock.stdout]) assertClean(text, "locked");
        });

        test("no daemon: the helpers do not start one", async () => {
            await daemon.stop();
            daemon = null;
            await waitFor(async () => !existsSync(home.daemonFile) || !pidAlive(readDaemonFile(home)?.pid ?? 0), 5000, "daemon gone");
            const git = await cli(["credential", "git", "--host", "example.com", "--id", ids.gitID, "get"], { input: "protocol=https\nhost=example.com\n\n" });
            assert.equal(git.code, 0);
            assert.match(git.stderr, /unlock/);
            assert.equal((await cli(["credential", "aws", "--id", ids.awsID])).code, 1);
            assert.equal((await docker("get", "docker.io")).code, 1);
            const info = readDaemonFile(home);
            assert.ok(!info || !pidAlive(info.pid), "a helper started the daemon");
        });
    });

    describe("idle timer (H2)", () => {
        const TTL = 1500;
        before(async () => {
            // Each test starts its own daemon with a short idle time
            await daemon?.stop();
            daemon = null;
        });
        /** null once the daemon has stopped and removed daemon.json (a slow runner gets there mid-loop) */
        const listSources = async (renew) => {
            const info = readDaemonFile(home);
            if (!info) return null;
            return rawRequest({
                port: info.port,
                method: "POST",
                headers: { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" },
                body: JSON.stringify({ type: "list-sources", payload: { locked: true, unlocked: true }, ...(renew === false ? { renew: false } : {}) })
            });
        };

        test("requests keep the daemon alive past its idle time (control)", async () => {
            const timed = await startDaemon(home, TTL);
            try {
                for (let i = 0; i < 8; i++) {
                    assert.equal((await listSources())?.status, 200, "the control daemon stopped although it was used");
                    await new Promise((resolve) => setTimeout(resolve, 300));
                }
                assert.equal(timed.proc.exitCode, null, "the control daemon stopped although it was used");
            } finally {
                await timed.stop();
            }
        });

        test("helper requests (renew: false) and bcup credential calls do not", async () => {
            const timed = await startDaemon(home, TTL);
            try {
                const started = Date.now();
                const stopped = timed.waitExit(TTL + 3000);
                while (timed.proc.exitCode === null && Date.now() - started < TTL + 2500) {
                    await listSources(false).catch(() => {});
                    await cli(["credential", "aws", "--id", ids.awsID]).catch(() => {});
                    await new Promise((resolve) => setTimeout(resolve, 200));
                }
                await stopped;
            } finally {
                await timed.stop();
            }
        });
    });
});
