// The clipboard (step 3b, C-058). The value goes to the clipboard tool on stdin, never
// as an argument. Clearing is done by a detached copy of this program that gets only a
// salted hash of the value, also on stdin, and clears the clipboard after the delay
// only if it still holds that value.
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { which } from "../library/which.js";

/** Hidden argument that starts the clear helper (as --daemon starts the daemon) */
export const CLEAR_HELPER_ARG = "--clipboard-clear";

const TOOL_TIMEOUT = 10000;
const MAX_HELPER_INPUT = 4096;

type Command = [string, Array<string>];

interface Tool {
    name: ToolName;
    copy: Command;
    paste: Command;
}

type ToolName = "wl-clipboard" | "xclip" | "xsel" | "pbcopy" | "powershell";

const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-STA", "-Command"];

/** Clipboard formats Windows reads as "keep this out of clipboard history and cloud clipboard" (B-844, as desktop's B-8) */
export const WINDOWS_CONCEAL_FORMATS = ["ExcludeClipboardContentFromMonitorProcessing", "CanIncludeInClipboardHistory", "CanUploadToCloudClipboard"];

/**
 * Windows copy: the text plus the three formats, each a DWORD 0. Set-Clipboard cannot add
 * formats, so this goes through .NET's DataObject; SetDataObject(..., $true) keeps the
 * data after PowerShell exits. An empty value clears the clipboard.
 */
const WINDOWS_COPY = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "[Console]::InputEncoding = [Text.Encoding]::UTF8",
    "$v = [Console]::In.ReadToEnd()",
    "if ($v.Length -eq 0) { [Windows.Forms.Clipboard]::Clear(); exit 0 }",
    "$d = New-Object Windows.Forms.DataObject",
    "$d.SetData([Windows.Forms.DataFormats]::UnicodeText, $v)",
    `foreach ($f in @(${WINDOWS_CONCEAL_FORMATS.map(name => `'${name}'`).join(", ")})) { $d.SetData($f, [IO.MemoryStream]::new([byte[]](0, 0, 0, 0))) }`,
    "[Windows.Forms.Clipboard]::SetDataObject($d, $true)"
].join("; ");

function toolByName(name: ToolName): Tool | null {
    switch (name) {
        case "powershell": {
            // An absolute path: Windows also looks in the working folder for a bare name
            const exe = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
            return {
                name,
                copy: [exe, [...POWERSHELL_ARGS, WINDOWS_COPY]],
                paste: [exe, [...POWERSHELL_ARGS, "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $c = Get-Clipboard -Raw; if ($c) { [Console]::Out.Write($c) }"]]
            };
        }
        case "pbcopy": {
            const copy = which("pbcopy");
            const paste = which("pbpaste");
            return copy && paste ? { name, copy: [copy, []], paste: [paste, []] } : null;
        }
        case "wl-clipboard": {
            const copy = which("wl-copy");
            const paste = which("wl-paste");
            return copy && paste ? { name, copy: [copy, []], paste: [paste, ["--no-newline"]] } : null;
        }
        case "xclip": {
            const xclip = which("xclip");
            return xclip ? { name, copy: [xclip, ["-selection", "clipboard"]], paste: [xclip, ["-selection", "clipboard", "-o"]] } : null;
        }
        case "xsel": {
            const xsel = which("xsel");
            return xsel ? { name, copy: [xsel, ["--clipboard", "--input"]], paste: [xsel, ["--clipboard", "--output"]] } : null;
        }
    }
}

/** The clipboard tool for this session, or null */
export function findTool(): Tool | null {
    if (process.platform === "win32") return toolByName("powershell");
    if (process.platform === "darwin") return toolByName("pbcopy");
    const candidates: Array<ToolName> = [];
    if (process.env.WAYLAND_DISPLAY) candidates.push("wl-clipboard");
    if (process.env.DISPLAY) candidates.push("xclip", "xsel");
    for (const name of candidates) {
        const tool = toolByName(name);
        if (tool) return tool;
    }
    return null;
}

/** Run a tool; resolves its exit code and stdout */
function run([file, args]: Command, input: string | null): Promise<{ code: number | null; stdout: string }> {
    return new Promise((resolve, reject) => {
        // xclip and wl-copy leave a child behind that serves the clipboard: wait for the
        // tool's own exit, and give that child no pipe of ours to hold open
        const proc = spawn(file, args, {
            stdio: [input === null ? "ignore" : "pipe", input === null ? "pipe" : "ignore", "ignore"],
            windowsHide: true
        });
        const chunks: Array<Buffer> = [];
        proc.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
        const timer = setTimeout(() => {
            proc.kill();
            reject(new Error(`${path.basename(file)} did not finish`));
        }, TOOL_TIMEOUT);
        proc.on("error", err => {
            clearTimeout(timer);
            reject(err);
        });
        const done = (code: number | null) => {
            clearTimeout(timer);
            resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") });
        };
        if (input === null) proc.on("close", done);
        else proc.on("exit", done);
        if (proc.stdin) {
            proc.stdin.on("error", () => {});
            proc.stdin.end(input);
        }
    });
}

async function write(tool: Tool, value: string) {
    const { code } = await run(tool.copy, value);
    if (code !== 0) throw new Error(`The clipboard tool (${tool.name}) failed with exit code ${code}`);
}

async function read(tool: Tool): Promise<string> {
    const { code, stdout } = await run(tool.paste, null);
    if (code !== 0) throw new Error(`The clipboard tool (${tool.name}) failed with exit code ${code}`);
    return stdout;
}

const saltedHash = (salt: Buffer, value: string) => createHash("sha256").update(salt).update(value, "utf8").digest();

/** Copy, then start the helper that clears the clipboard after clearAfter seconds */
export async function copyAndClear(tool: Tool, value: string, clearAfter: number): Promise<void> {
    await write(tool, value);
    const salt = randomBytes(16);
    const message = JSON.stringify({
        tool: tool.name,
        salt: salt.toString("hex"),
        hash: saltedHash(salt, value).toString("hex"),
        delayMs: clearAfter * 1000
    });
    const helper = spawn(process.execPath, [process.argv[1], CLEAR_HELPER_ARG], {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true
    });
    await new Promise<void>((resolve, reject) => {
        helper.on("error", reject);
        helper.stdin!.on("error", reject);
        helper.stdin!.end(message, () => resolve());
    });
    helper.unref();
}

function readStdin(): Promise<string> {
    return new Promise((resolve, reject) => {
        let text = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk: string) => {
            text += chunk;
            if (text.length > MAX_HELPER_INPUT) reject(new Error("Too much input"));
        });
        process.stdin.on("end", () => resolve(text));
        process.stdin.on("error", reject);
    });
}

const TOOL_NAMES: Array<ToolName> = ["wl-clipboard", "xclip", "xsel", "pbcopy", "powershell"];

/** The clear helper: wait, then clear the clipboard if it still holds the value */
export async function runClearHelper(): Promise<void> {
    const input = JSON.parse(await readStdin()) as Record<string, unknown>;
    const { tool: name, salt, hash, delayMs } = input;
    if (
        typeof name !== "string" ||
        !TOOL_NAMES.includes(name as ToolName) ||
        typeof salt !== "string" ||
        !/^[0-9a-f]{32}$/.test(salt) ||
        typeof hash !== "string" ||
        !/^[0-9a-f]{64}$/.test(hash) ||
        typeof delayMs !== "number" ||
        !Number.isInteger(delayMs) ||
        delayMs < 1000 ||
        delayMs > 600000
    ) {
        throw new Error("Bad clear request");
    }
    const tool = toolByName(name as ToolName);
    if (!tool) return;
    await new Promise(resolve => setTimeout(resolve, delayMs));
    const current = saltedHash(Buffer.from(salt, "hex"), await read(tool));
    if (timingSafeEqual(current, Buffer.from(hash, "hex"))) {
        await write(tool, "");
    }
}
