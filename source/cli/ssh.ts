// ssh add (step 3e, C-058; upstream #15): an SSH key entry into ssh-agent. The private
// key goes to `ssh-add -` on stdin, never as an argument or into a file, and the agent
// keeps it for a limited time only (default an hour).
import { spawn } from "node:child_process";
import { call } from "./daemon.js";
import { CliError, usageError } from "./errors.js";
import { Context, Values, entryRef, output } from "./commands.js";
import { system32, which } from "../library/which.js";
import { safeText } from "../library/terminal.js";
import { DaemonCommand, ErrorCode, GetFieldResponse } from "../types.js";

const DEFAULT_LIFETIME = 3600;
const MAX_LIFETIME = 86400;
const SSH_ADD_TIMEOUT = 120000;

function findSshAdd(): string | null {
    return process.platform === "win32" ? system32("OpenSSH", "ssh-add.exe") : which("ssh-add");
}

/** Runs ssh-add with the key on stdin; a passphrase, if the key has one, ssh-add asks for on the terminal */
function runSshAdd(file: string, args: Array<string>, key: string): Promise<{ code: number | null; stderr: string }> {
    return new Promise((resolve, reject) => {
        const proc = spawn(file, args, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
        let stderr = "";
        proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
        const timer = setTimeout(() => {
            proc.kill();
            reject(new CliError(ErrorCode.Error, "ssh-add did not finish"));
        }, SSH_ADD_TIMEOUT);
        proc.on("error", err => {
            clearTimeout(timer);
            reject(err);
        });
        proc.on("close", code => {
            clearTimeout(timer);
            resolve({ code, stderr });
        });
        proc.stdin.on("error", () => {});
        proc.stdin.end(key);
    });
}

export async function sshAdd(ctx: Context, positionals: Array<string>, values: Values) {
    const lifetimeText = typeof values.lifetime === "string" ? values.lifetime : `${DEFAULT_LIFETIME}`;
    const lifetime = /^\d{1,5}$/.test(lifetimeText) ? Number(lifetimeText) : NaN;
    if (!(lifetime >= 1 && lifetime <= MAX_LIFETIME)) throw usageError(`--lifetime takes 1 to ${MAX_LIFETIME} seconds`);
    const confirm = values.confirm === true;
    // Before the key leaves the daemon
    if (process.platform !== "win32" && !process.env.SSH_AUTH_SOCK) {
        throw new CliError(ErrorCode.Error, "No ssh-agent: SSH_AUTH_SOCK is not set (start one with: eval \"$(ssh-agent)\")");
    }
    const sshAddFile = findSshAdd();
    if (!sshAddFile) throw new CliError(ErrorCode.Error, "ssh-add not found: install OpenSSH");
    const ref = await entryRef(positionals, values, "ssh add");
    const { value, ...found } = await call<GetFieldResponse>(DaemonCommand.GetField, { ...ref, field: "privateKey" });
    const key = value.endsWith("\n") ? value : `${value}\n`;
    const args = ["-t", `${lifetime}`, ...(confirm ? ["-c"] : []), "-"];
    const { code, stderr } = await runSshAdd(sshAddFile, args, key);
    if (code !== 0) {
        // Windows' ssh-add can fail without a message on its stderr (no agent, for one)
        const hint = process.platform === "win32" ? ': is the "OpenSSH Authentication Agent" service running?' : "";
        throw new CliError(ErrorCode.Error, `ssh-add failed: ${stderr.trim() || `exit code ${code}${hint}`}`);
    }
    output(ctx, { vault: found.vault, entry: found.entry, lifetime, confirm }, () =>
        console.log(`Added ${safeText(found.entry.title)} to ssh-agent for ${lifetime} s${confirm ? ", confirming each use" : ""}`)
    );
}
