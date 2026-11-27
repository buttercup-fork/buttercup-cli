// Windows copy keeps the value out of clipboard history and cloud clipboard (B-844): the
// clipboard holds the text plus the three formats Windows reads for that, as desktop
// sets them (B-8). This uses the real clipboard, so it runs only on Windows and only
// with BCUP_TEST_REAL_CLIPBOARD=1; it overwrites what is there and clears it at the end.
// The positive control copies "bcup-b844-control" the plain way, so with clipboard
// history on, that string shows up in Win+V.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./helpers.mjs";

const run = process.platform === "win32" && process.env.BCUP_TEST_REAL_CLIPBOARD === "1";
const skip = !run && "Windows only, with BCUP_TEST_REAL_CLIPBOARD=1 (overwrites the clipboard)";

const POWERSHELL = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** The clipboard's formats and text, read by a separate PowerShell */
function clipboardNow() {
    const script =
        "Add-Type -AssemblyName System.Windows.Forms; $d = [Windows.Forms.Clipboard]::GetDataObject(); " +
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
        "[Console]::Out.Write((ConvertTo-Json -Compress @{ formats = @($d.GetFormats()); text = [string]$d.GetData('UnicodeText') }))";
    const result = spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}

function copyWith(command, value) {
    const [file, args] = command;
    const result = spawnSync(file, args, { input: value, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
}

describe("Windows copy: out of clipboard history and cloud clipboard (B-844)", { skip }, () => {
    test("the copied text carries the three formats", async () => {
        const { WINDOWS_CONCEAL_FORMATS, findTool } = await import(pathToFileURL(path.join(ROOT, "dist", "cli", "clipboard.js")).href);
        const tool = findTool();
        const value = `bcup-b844-${Date.now()}`;
        try {
            copyWith(tool.copy, value);
            const now = clipboardNow();
            assert.equal(now.text, value);
            for (const format of WINDOWS_CONCEAL_FORMATS) assert.ok(now.formats.includes(format), `missing ${format}: ${now.formats.join(", ")}`);
        } finally {
            copyWith(tool.copy, "");
        }
    });

    test("positive control: plain Set-Clipboard carries none of them", async () => {
        const { WINDOWS_CONCEAL_FORMATS } = await import(pathToFileURL(path.join(ROOT, "dist", "cli", "clipboard.js")).href);
        const plain = [POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", "$v = [Console]::In.ReadToEnd(); Set-Clipboard -Value $v"]];
        try {
            copyWith(plain, "bcup-b844-control");
            const now = clipboardNow();
            assert.equal(now.text, "bcup-b844-control");
            for (const format of WINDOWS_CONCEAL_FORMATS) assert.ok(!now.formats.includes(format), `unexpected ${format}`);
        } finally {
            copyWith([POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", "Set-Clipboard -Value $null"]], "");
        }
    });
});
