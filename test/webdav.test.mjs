// The command line, step 4a (C-059, B-332): vaults on a WebDAV server. A small WebDAV
// server from helpers.mjs stands in for the real one and logs every request.
//
// What 4a promises:
// - bcup vault add <http(s) URL of the vault file> [--username u] [--name n] [--create]:
//   an http(s) argument means WebDAV. The vault name defaults to the file name.
// - Passwords never come from arguments. With --username: two hidden prompts on a
//   terminal (master, then WebDAV), or with --password-stdin two lines (master, then
//   WebDAV). Without --username the server is used without sign-in and one line is read.
// - A URL with user:pass@, a query or a fragment, or no file path: exit 2, nothing sent.
// - Plain http to another computer is refused (exit 2, the message names --allow-http)
//   before anything is sent; loopback http is allowed (B-684's rule, C-044). The daemon
//   checks it too. --allow-http adds it with a warning on stderr.
// - --create refuses a file that exists on the server (exit 1, code exists, nothing
//   written); without --create a missing file exits 3.
// - A wrong WebDAV password: exit 1 "WebDAV sign-in failed", nothing of the password or
//   the server's reply printed, and the vault is not added.
// - The WebDAV password is stored only inside core's encrypted credentials.
// - Changes are saved to the server; unlock fetches the vault from it again.
// - A redirect to another host carries no sign-in.
// - A vault over core's WebDAV size limit is refused (B-629).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
    makeFixtureVault,
    nonLoopbackIPv4,
    readVaultFile,
    runCli,
    send,
    startDaemon,
    startWebDAVServer,
    useTempHome
} from "./helpers.mjs";

const home = useTempHome();

const PASSWORD = "webdav test master password";
const DAV_USER = "davuser";
const DAV_PASSWORD = "dav-secret-password-4K7";
const BOTH_IN = `${PASSWORD}\n${DAV_PASSWORD}\n`;
const REMOTE = "/vaults/work.bcup";

const cli = (args, options = {}) => runCli(args, home.env, { cwd: home.home, ...options });

function json(result) {
    try {
        return JSON.parse(result.stdout);
    } catch {
        assert.fail(`not JSON (exit ${result.code}): ${result.stdout}${result.stderr}`);
    }
}

function ok(result, label = "") {
    assert.equal(result.code, 0, `${label} exit ${result.code}: ${result.stdout}${result.stderr}`);
    return result;
}

function noLeak(result, values) {
    for (const value of values) {
        assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value), `printed: ${value}`);
    }
}

/** The vault the server holds at this path, read with core directly */
async function remoteVault(server, remotePath) {
    const file = path.join(home.home, `remote-${Date.now()}.bcup`);
    writeFileSync(file, server.files.get(remotePath));
    return readVaultFile(file, PASSWORD);
}

const countFor = (server, remotePath, method = null) =>
    server.requests.filter((item) => item.path === remotePath && (method === null || item.method === method)).length;

describe("WebDAV vaults (4a)", () => {
    let daemon;
    let server;

    before(async () => {
        server = await startWebDAVServer({ username: DAV_USER, password: DAV_PASSWORD });
        const fixture = path.join(home.home, "fixture.bcup");
        await makeFixtureVault(fixture, PASSWORD);
        server.files.set(REMOTE, readFileSync(fixture));
        daemon = await startDaemon(home);
    });

    after(async () => {
        await daemon?.stop();
        await server?.close();
        home.cleanup();
    });

    test("help shows vault add with a URL, --username and --allow-http", async () => {
        const { stdout } = ok(await cli(["help"]));
        assert.match(stdout, /vault add <file\|url>/);
        assert.match(stdout, /--username/);
        assert.match(stdout, /--allow-http/);
    });

    test("vault add <url> --username --password-stdin (two lines): added, unlocked, type webdav", async () => {
        const result = ok(
            await cli(["vault", "add", `${server.url}${REMOTE}`, "--username", DAV_USER, "--password-stdin", "--json"], {
                input: BOTH_IN
            })
        );
        const out = json(result);
        assert.equal(out.vault.name, "work");
        assert.equal(out.vault.type, "webdav");
        assert.equal(out.vault.status, "unlocked");
        noLeak(result, [PASSWORD, DAV_PASSWORD]);
        const tree = json(ok(await cli(["list", "work", "--json"])));
        assert.ok(tree.groups.some((group) => group.title === "Email"));
        assert.ok(server.requests.some((item) => item.method === "GET" && item.path === REMOTE));
    });

    test("the WebDAV password is stored only encrypted", () => {
        const stored = readFileSync(path.join(home.configDir, "sources.json"), "utf8");
        assert.ok(stored.length > 0);
        for (const value of [DAV_PASSWORD, PASSWORD, DAV_USER, server.url]) {
            assert.ok(!stored.includes(value), `sources.json holds ${value} in plain text`);
        }
    });

    test("a change is saved to the server", async () => {
        const puts = countFor(server, REMOTE, "PUT");
        ok(await cli(["entry", "add", "work/Email/Saved", "--password-stdin"], { input: "saved-pass\n" }));
        assert.ok(countFor(server, REMOTE, "PUT") > puts, "no PUT reached the server");
        const vault = await remoteVault(server, REMOTE);
        const email = vault.getGroups().find((group) => group.getTitle() === "Email");
        assert.ok(email.getEntries().some((entry) => entry.getProperty("title") === "Saved"));
    });

    test("lock, then unlock with one stdin line fetches the vault from the server again", async () => {
        ok(await cli(["lock", "work"]));
        const gets = countFor(server, REMOTE, "GET");
        const wrong = await cli(["unlock", "work", "--password-stdin"], { input: "wrong-typed-password\n" });
        assert.equal(wrong.code, 1);
        assert.equal(wrong.stderr.trim(), "bcup: Wrong master password for work");
        assert.equal(countFor(server, REMOTE, "GET"), gets, "a wrong master password reached the server");
        ok(await cli(["unlock", "work", "--password-stdin"], { input: `${PASSWORD}\n` }));
        assert.ok(countFor(server, REMOTE, "GET") > gets, "unlock did not fetch from the server");
        assert.equal((await cli(["get", "work/Email/Saved"])).stdout.trim(), "saved-pass");
    });

    test("--username with one stdin line: exit 2, nothing sent", async () => {
        const remote = "/vaults/one-line.bcup";
        const result = await cli(["vault", "add", `${server.url}${remote}`, "--username", DAV_USER, "--password-stdin"], {
            input: `${PASSWORD}\n`
        });
        assert.equal(result.code, 2, result.stderr);
        assert.match(result.stderr, /second line/);
        assert.equal(countFor(server, remote), 0);
    });

    test("a wrong WebDAV password: exit 1, sign-in failed, nothing of it or the reply printed, not added", async () => {
        const wrong = "wrong-dav-password-8Z";
        const result = await cli(
            ["vault", "add", `${server.url}${REMOTE}`, "--username", DAV_USER, "--name", "wrong", "--password-stdin", "--json"],
            { input: `${PASSWORD}\n${wrong}\n` }
        );
        assert.equal(result.code, 1, result.stdout);
        assert.match(json(result).error.message, /WebDAV sign-in failed/);
        noLeak(result, [wrong, PASSWORD, "sign-in reply body"]);
        const list = json(ok(await cli(["vault", "list", "--json"])));
        assert.ok(!list.vaults.some((vault) => vault.name === "wrong"));
    });

    test("a wrong master password for a vault on the server: exit 1, says so, not added (B-909)", async () => {
        const result = await cli(
            ["vault", "add", `${server.url}${REMOTE}`, "--username", DAV_USER, "--name", "wrong", "--password-stdin"],
            { input: `wrong-typed-password\n${DAV_PASSWORD}\n` }
        );
        assert.equal(result.code, 1);
        assert.match(result.stderr, /^bcup: Could not open http.*: wrong master password, or the file is damaged$/m);
        noLeak(result, ["wrong-typed-password", DAV_PASSWORD]);
        const list = json(ok(await cli(["vault", "list", "--json"])));
        assert.ok(!list.vaults.some((vault) => vault.name === "wrong"));
    });

    test("--create writes a new vault to the server", async () => {
        const remote = "/vaults/fresh.bcup";
        ok(
            await cli(["vault", "add", `${server.url}${remote}`, "--username", DAV_USER, "--create", "--password-stdin"], {
                input: BOTH_IN
            })
        );
        assert.ok(server.files.has(remote));
        await remoteVault(server, remote);
    });

    test("--create refuses a file that is on the server: exit 1, exists, nothing written", async () => {
        const puts = countFor(server, REMOTE, "PUT");
        const before = server.files.get(REMOTE);
        const result = await cli(
            ["vault", "add", `${server.url}${REMOTE}`, "--username", DAV_USER, "--name", "again", "--create", "--password-stdin", "--json"],
            { input: BOTH_IN }
        );
        assert.equal(result.code, 1, result.stdout);
        assert.equal(json(result).error.code, "exists");
        assert.equal(countFor(server, REMOTE, "PUT"), puts);
        assert.equal(server.files.get(REMOTE), before);
    });

    test("a missing file without --create: exit 3", async () => {
        const result = await cli(
            ["vault", "add", `${server.url}/vaults/missing.bcup`, "--username", DAV_USER, "--password-stdin"],
            { input: BOTH_IN }
        );
        assert.equal(result.code, 3, result.stderr);
    });

    test("a URL with user:pass@, a query, a fragment or no file path: exit 2, nothing sent", async () => {
        const count = server.requests.length;
        const bad = [
            `http://${DAV_USER}:${DAV_PASSWORD}@127.0.0.1:${server.port}${REMOTE}`,
            `${server.url}${REMOTE}?x=1`,
            `${server.url}${REMOTE}#x`,
            `${server.url}/`,
            `${server.url}/vaults/`,
            "ftp://127.0.0.1/vault.bcup"
        ];
        for (const url of bad) {
            const result = await cli(["vault", "add", url, "--username", DAV_USER, "--name", "bad", "--password-stdin"], {
                input: BOTH_IN
            });
            assert.equal(result.code, 2, `${url}: ${result.stderr}`);
            assert.match(result.stderr, /URL/, url);
            noLeak(result, [DAV_PASSWORD]);
        }
        assert.equal(server.requests.length, count);
    });

    test("no --username: no sign-in, one stdin line", async () => {
        const open = await startWebDAVServer();
        try {
            ok(await cli(["vault", "add", `${open.url}/open.bcup`, "--create", "--password-stdin"], { input: `${PASSWORD}\n` }));
            assert.ok(open.files.has("/open.bcup"));
            assert.ok(open.requests.length > 0 && open.requests.every((item) => item.auth === null));
        } finally {
            await open.close();
        }
    });

    test("a redirect to another host carries no sign-in", async (t) => {
        const other = await startWebDAVServer();
        const hop = await startWebDAVServer({
            username: DAV_USER,
            password: DAV_PASSWORD,
            intercept: (req, res, urlPath) => {
                res.writeHead(302, { Location: `http://localhost:${other.port}${urlPath}` }).end();
                return true;
            }
        });
        try {
            await cli(["vault", "add", `${hop.url}/hop.bcup`, "--username", DAV_USER, "--name", "hop", "--password-stdin"], {
                input: BOTH_IN
            });
            assert.ok(hop.requests.length > 0, "the first server got no request");
            t.diagnostic(`requests that followed the redirect: ${other.requests.length}`);
            for (const item of other.requests) assert.equal(item.auth, null, "the sign-in went to the other host");
        } finally {
            await hop.close();
            await other.close();
        }
    });

    test("a redirect to the same host on another port carries no sign-in (B-710)", async () => {
        // Another port is another origin: another service may listen there
        const other = await startWebDAVServer();
        const hop = await startWebDAVServer({
            username: DAV_USER,
            password: DAV_PASSWORD,
            intercept: (req, res, urlPath) => {
                res.writeHead(302, { Location: `http://127.0.0.1:${other.port}${urlPath}` }).end();
                return true;
            }
        });
        try {
            await cli(["vault", "add", `${hop.url}/hop.bcup`, "--username", DAV_USER, "--name", "hop", "--password-stdin"], {
                input: BOTH_IN
            });
            assert.ok(hop.requests.length > 0, "the first server got no request");
            assert.ok(other.requests.length > 0, "the redirect was not followed, so the test proves nothing");
            for (const item of other.requests) assert.equal(item.auth, null, "the sign-in went to the other port");
        } finally {
            await hop.close();
            await other.close();
        }
    });

    describe("plain http to another computer", { skip: !nonLoopbackIPv4() && "no IPv4 address but loopback" }, () => {
        let lan;

        before(async () => {
            lan = await startWebDAVServer({ host: nonLoopbackIPv4(), username: DAV_USER, password: DAV_PASSWORD });
        });

        after(async () => {
            await lan?.close();
        });

        test("refused: exit 2, names --allow-http, nothing sent", async () => {
            const result = await cli(["vault", "add", `${lan.url}/lan.bcup`, "--username", DAV_USER, "--create", "--password-stdin"], {
                input: BOTH_IN
            });
            assert.equal(result.code, 2, result.stderr);
            assert.match(result.stderr, /--allow-http/);
            assert.equal(lan.requests.length, 0);
        });

        test("the daemon refuses it too, without --allow-http", async () => {
            const reply = await send(home, "add-vault", {
                type: "webdav",
                name: "lan-direct",
                masterPassword: PASSWORD,
                initialise: true,
                url: `${lan.url}/lan-direct.bcup`,
                username: DAV_USER,
                password: DAV_PASSWORD
            });
            assert.equal(reply.status, "error");
            assert.equal(reply.code, "usage");
            assert.match(reply.error, /--allow-http/);
            assert.equal(lan.requests.length, 0);
        });

        test("--allow-http adds it, with a warning", async () => {
            const result = ok(
                await cli(
                    ["vault", "add", `${lan.url}/lan.bcup`, "--username", DAV_USER, "--create", "--allow-http", "--password-stdin"],
                    { input: BOTH_IN }
                )
            );
            assert.match(result.stderr, /unencrypted/i);
            assert.ok(lan.files.has("/lan.bcup"));
        });
    });

    test("a vault over the size limit is refused (B-629)", async () => {
        const big = await startWebDAVServer({
            intercept: (req, res, urlPath) => {
                if (req.method !== "GET" || urlPath !== "/big.bcup") return false;
                res.writeHead(200, { "Content-Type": "application/octet-stream" });
                const chunk = Buffer.alloc(1024 * 1024, 0x41);
                let sent = 0;
                const pump = () => {
                    while (sent < 201) {
                        sent++;
                        if (!res.write(chunk)) return res.once("drain", pump);
                    }
                    res.end();
                };
                res.on("error", () => {});
                pump();
                return true;
            }
        });
        try {
            big.files.set("/big.bcup", Buffer.from("x"));
            const result = await cli(["vault", "add", `${big.url}/big.bcup`, "--password-stdin"], { input: `${PASSWORD}\n`, timeoutMs: 60000 });
            assert.equal(result.code, 1, result.stderr);
            ok(await cli(["status"]), "the daemon still answers");
        } finally {
            await big.close();
        }
    });
});
