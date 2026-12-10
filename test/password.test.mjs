// Password prompts on a terminal (B-897). Adding a WebDAV vault asks for two passwords,
// and a prompt that said only "Password:" left it unclear which one it wanted first.
// The contract (source/cli/password.ts, dist/cli/password.js):
// - readPassword asks "Vault password:" (and "Vault password again:" when confirming),
//   unless the caller names what it asks for (entry add: "Password:").
// - readPasswordPair asks "Vault password:" first, then "WebDAV password:".
// The prompts are recorded by replacing inquirer.prompt, with stdin marked as a terminal.
import { after, afterEach, before, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import inquirer from "inquirer";
import { ROOT } from "./helpers.mjs";

const { readPassword, readPasswordPair } = await import(pathToFileURL(path.join(ROOT, "dist", "cli", "password.js")).href);

describe("password prompts on a terminal (B-897)", () => {
    const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    let asked;

    before(() => {
        Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    });
    after(() => {
        if (original) Object.defineProperty(process.stdin, "isTTY", original);
        else delete process.stdin.isTTY;
    });

    function answer(...values) {
        asked = [];
        mock.method(inquirer, "prompt", async (questions) => {
            asked.push(questions[0].message);
            return { value: values.shift() };
        });
    }
    afterEach(() => mock.restoreAll());

    test("a vault's password: 'Vault password:'", async () => {
        answer("master");
        assert.equal(await readPassword({ fromStdin: false }), "master");
        assert.deepEqual(asked, ["Vault password:"]);
    });

    test("a new vault: 'Vault password:' twice", async () => {
        answer("master", "master");
        assert.equal(await readPassword({ fromStdin: false, confirm: true }), "master");
        assert.deepEqual(asked, ["Vault password:", "Vault password again:"]);
    });

    test("a WebDAV vault: the vault password first, then the WebDAV password, each named", async () => {
        answer("master", "dav");
        assert.deepEqual(await readPasswordPair({ fromStdin: false }), ["master", "dav"]);
        assert.deepEqual(asked, ["Vault password:", "WebDAV password:"]);
    });

    test("a new WebDAV vault: the vault password twice, then the WebDAV password", async () => {
        answer("master", "master", "dav");
        assert.deepEqual(await readPasswordPair({ fromStdin: false, confirm: true }), ["master", "dav"]);
        assert.deepEqual(asked, ["Vault password:", "Vault password again:", "WebDAV password:"]);
    });

    test("an entry's password keeps its own name: 'Password:'", async () => {
        answer("secret", "secret");
        assert.equal(await readPassword({ fromStdin: false, confirm: true, label: "Password" }), "secret");
        assert.deepEqual(asked, ["Password:", "Password again:"]);
    });
});
