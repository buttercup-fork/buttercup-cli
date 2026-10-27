import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import createMode from "stat-mode";
import { getConfigDirectory } from "./config.js";
import { RSAKeyPair } from "../types.js";

// Key generation based off this article: https://www.sohamkamani.com/nodejs/rsa-encryption/

export function generateKeyPair(): Promise<RSAKeyPair> {
    return new Promise((resolve, reject) => {
        crypto.generateKeyPair(
            "rsa",
            {
                modulusLength: 2048,
                publicKeyEncoding: {
                    type: "spki",
                    format: "pem"
                },
                privateKeyEncoding: {
                    type: "pkcs8",
                    format: "pem"
                }
            },
            (err: Error | null, pubKey: string, privKey: string) => {
                if (err) return reject(err);
                resolve({
                    public: pubKey,
                    private: privKey
                });
            }
        );
    });
}

export async function getKeys(): Promise<RSAKeyPair> {
    const keyPath = getConfigDirectory();
    await mkdir(keyPath, { recursive: true });
    const raw = await readFile(path.join(keyPath, "daemon.bcupkp"), "utf8");
    const payload = JSON.parse(raw) as {
        keys: RSAKeyPair,
        ts: string
    };
    return payload.keys;
}

export async function storeKeys(keyPair: RSAKeyPair) {
    const keyPath = getConfigDirectory();
    await mkdir(keyPath, {
        recursive: true
    });
    const filename = path.join(keyPath, "daemon.bcupkp");
    await writeFile(filename, JSON.stringify({
        keys: keyPair,
        ts: (new Date()).toISOString()
    }));
    // Change permissions. The mode below is computed but never written back to the
    // file, so the key file keeps the default permissions (B-319, fixed in step 2).
    const fileStat = await stat(filename);
    const mode = createMode(fileStat);
    mode.owner.read = true;
    mode.owner.write = true;
    mode.owner.execute = false;
    mode.group.read = false;
    mode.group.write = false;
    mode.group.execute = false;
    mode.others.read = false;
    mode.others.write = false;
    mode.others.execute = false;
}
