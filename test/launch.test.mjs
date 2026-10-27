// The cli starting its own daemon (B-319, B-321), and a stale daemon.json whose port
// now belongs to someone else: the cli must check the daemon's proof before it sends
// any command, then start a daemon of its own.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
    LEGACY,
    LEGACY_PORT,
    ROOT,
    killStrayDaemons,
    pidAlive,
    readDaemonFile,
    runCli,
    stopDaemonFromFile,
    useTempHome,
    waitFor
} from "./helpers.mjs";

describe("the cli starts its own daemon", () => {
    const home = useTempHome();

    after(async () => {
        await stopDaemonFromFile(home);
        killStrayDaemons();
        home.cleanup();
    });

    test("starts it in the user's home and uses it", async () => {
        const { code, stdout, stderr } = await runCli(["list", "vaults", "--output", "json"], home.env);
        assert.equal(code, 0, stdout + stderr);
        assert.deepEqual(JSON.parse(stdout), []);
        assert.ok(readDaemonFile(home), `no daemon.json in the test home (${home.daemonFile})`);
    });

    test("passes the daemon no keys and writes no key file (B-319, B-321)", { skip: !existsSync("/proc") && "needs /proc" }, () => {
        const info = readDaemonFile(home);
        assert.ok(info, `no ${home.daemonFile}`);
        const environ = readFileSync(`/proc/${info.pid}/environ`, "utf8").split("\0");
        assert.deepEqual(environ.filter((item) => /^(PUBLIC|PRIVATE)_KEY=/.test(item)).map((item) => item.split("=")[0]), []);
        assert.equal(existsSync(path.join(home.configDir, "daemon.bcupkp")), false, "daemon.bcupkp written");
    });

    test("bcup shutdown stops it and daemon.json goes", async () => {
        const info = readDaemonFile(home);
        assert.ok(info, `no ${home.daemonFile}`);
        const { code, stdout } = await runCli(["shutdown"], home.env);
        assert.equal(code, 0, stdout);
        await waitFor(async () => !pidAlive(info.pid), 5000, "daemon to exit");
        assert.equal(existsSync(home.daemonFile), false, "daemon.json left behind");
    });
});

describe("a stale daemon.json pointing at someone else's server", () => {
    const home = useTempHome();
    const requests = [];
    let fake;
    let fakePort;

    before(async () => {
        // Answers everything with 200 and what the old daemon's GET / said, but holds no token
        fake = createServer((req, res) => {
            let body = "";
            req.on("data", (chunk) => (body += chunk));
            req.on("end", () => {
                requests.push({ method: req.method, url: req.url, body });
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: true, type: "bcup-cli-daemon", ttl: "600000" }));
            });
        });
        // The old cli only knows the fixed port; the new one reads it from daemon.json
        await new Promise((resolve, reject) => {
            fake.once("error", reject);
            fake.listen(LEGACY ? LEGACY_PORT : 0, "127.0.0.1", resolve);
        });
        fakePort = fake.address().port;
        mkdirSync(home.configDir, { recursive: true, mode: 0o700 });
        // A pid that is alive (this test's), as after the dead daemon's pid was reused
        const stale = { pid: process.pid, port: fakePort, token: randomBytes(32).toString("base64url") };
        writeFileSync(home.daemonFile, JSON.stringify(stale), { mode: 0o600 });
        if (LEGACY) {
            // The old build's stale state is its key file from the dead daemon
            process.env.HOME = home.home;
            const { generateKeyPair, storeKeys } = await import(pathToFileURL(path.join(ROOT, "dist", "library", "keys.js")).href);
            await storeKeys(await generateKeyPair());
        }
    });

    after(async () => {
        await new Promise((resolve) => fake.close(resolve));
        await stopDaemonFromFile(home);
        killStrayDaemons();
        home.cleanup();
    });

    test("sends it no command, then starts and uses a real daemon", async () => {
        const { code, stdout, stderr } = await runCli(["list", "vaults", "--output", "json"], home.env);
        const commands = requests.filter((item) => item.method !== "GET" || item.body.length > 0);
        assert.deepEqual(commands, [], "sent a command to a server that gave no proof");
        assert.equal(code, 0, stdout + stderr);
        assert.deepEqual(JSON.parse(stdout), []);
        const info = readDaemonFile(home);
        assert.notEqual(info?.port, fakePort, "daemon.json still points at the fake");
        assert.notEqual(info?.pid, process.pid);
    });
});
