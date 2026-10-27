// daemon.json: where the daemon listens and the token it accepts. Only the user may
// read it: mode 0600 in a 0700 folder on POSIX; on Windows the folder sits in the
// user's profile, whose ACL already keeps other users out.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getConfigDirectory } from "./config.js";
import { DAEMON_FILE_NAME, DAEMON_PROOF_PREFIX } from "../symbols.js";

export interface DaemonInfo {
    pid: number;
    port: number;
    token: string;
}

const TOKEN_BYTES = 32;
const POSIX = process.platform !== "win32";

export function getDaemonFilePath(): string {
    return path.join(getConfigDirectory(), DAEMON_FILE_NAME);
}

/** The config folder, created user-only (and tightened if it already existed) */
export async function ensurePrivateConfigDirectory(): Promise<string> {
    const dir = getConfigDirectory();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (POSIX) await chmod(dir, 0o700);
    return dir;
}

/** Write a file only the user can read, replacing any old one in one step */
export async function writePrivateFile(filename: string, content: string): Promise<void> {
    const temp = `${filename}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
        await writeFile(temp, content, { mode: 0o600, flag: "wx" });
        if (POSIX) await chmod(temp, 0o600);
        await rename(temp, filename);
    } catch (err) {
        await rm(temp, { force: true });
        throw err;
    }
}

export function generateToken(): string {
    return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** Constant-time comparison; hashing first makes the lengths equal */
export function tokensEqual(given: string, expected: string): boolean {
    const a = createHash("sha256").update(given, "utf8").digest();
    const b = createHash("sha256").update(expected, "utf8").digest();
    return timingSafeEqual(a, b);
}

export function proofFor(token: string, challenge: string): string {
    return createHmac("sha256", token).update(DAEMON_PROOF_PREFIX + challenge).digest("hex");
}

export function proofMatches(token: string, challenge: string, proof: string | undefined): boolean {
    if (typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) return false;
    return timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(proofFor(token, challenge), "hex"));
}

export async function readDaemonInfo(): Promise<DaemonInfo | null> {
    let raw: string;
    try {
        raw = await readFile(getDaemonFilePath(), "utf8");
    } catch {
        return null;
    }
    try {
        const info = JSON.parse(raw) as Partial<DaemonInfo>;
        if (
            Number.isInteger(info.pid) &&
            Number.isInteger(info.port) &&
            (info.port as number) > 0 &&
            (info.port as number) < 65536 &&
            typeof info.token === "string" &&
            info.token.length > 0
        ) {
            return info as DaemonInfo;
        }
    } catch {}
    return null;
}

export async function writeDaemonInfo(info: DaemonInfo): Promise<void> {
    await ensurePrivateConfigDirectory();
    await writePrivateFile(getDaemonFilePath(), JSON.stringify(info));
}

/** Delete daemon.json if it is still this daemon's (a newer daemon may have replaced it) */
export async function removeDaemonInfo(token: string): Promise<void> {
    const info = await readDaemonInfo();
    if (info && tokensEqual(info.token, token)) {
        await rm(getDaemonFilePath(), { force: true });
    }
}
