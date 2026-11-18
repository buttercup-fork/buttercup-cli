// bcup setup and bcup preset list (B-795, C-093 to C-095). setup checks that an entry has
// a preset's fields (no value leaves the daemon) and prints one shell function for the
// user to paste into their shell's startup file; it writes no file itself.
import path from "node:path";
import { call } from "./daemon.js";
import { usageError } from "./errors.js";
import { Context, Values, entryRef, output } from "./commands.js";
import { findPreset, loadPresets } from "./presets.js";
import { SHELLS, Shell, shellFunction } from "./shellLine.js";
import { DaemonCommand, ResolveEnvResponse } from "../types.js";

const STARTUP_FILES: Record<Shell, string> = {
    bash: "~/.bashrc",
    zsh: "~/.zshrc",
    fish: "~/.config/fish/config.fish",
    powershell: "$PROFILE"
};

/** --shell, else PowerShell on Windows, else $SHELL when it is one of the four */
function chooseShell(value: unknown): Shell {
    if (typeof value === "string") {
        if (!(SHELLS as ReadonlyArray<string>).includes(value)) throw usageError(`No shell named ${value}: use --shell ${SHELLS.join(", ")}`);
        return value as Shell;
    }
    if (process.platform === "win32") return "powershell";
    const name = path.basename(process.env.SHELL ?? "");
    if ((SHELLS as ReadonlyArray<string>).includes(name)) return name as Shell;
    throw usageError(`Name your shell: --shell ${SHELLS.join(", ")}`);
}

export async function setup(ctx: Context, [presetName, target]: Array<string>, values: Values) {
    const id = typeof values.id === "string" ? values.id : undefined;
    if ((target === undefined) === (id === undefined)) throw usageError("Name the entry: bcup setup <preset> <entry>, or --id <id>");
    const shell = chooseShell(values.shell);
    const preset = findPreset(presetName);

    let program: string;
    const asked = typeof values.program === "string" ? values.program : undefined;
    if (preset.programs === null) {
        if (asked === undefined) throw usageError(`The ${preset.name} preset is for any program: name one with --program`);
        program = asked;
    } else if (asked !== undefined) {
        if (!preset.programs.includes(asked)) throw usageError(`The ${preset.name} preset is for ${preset.programs.join(", ")}, not ${asked}`);
        program = asked;
    } else {
        program = preset.programs[0];
    }

    // Field names only: the daemon answers present flags and never a value (F5)
    const ref = await entryRef(target !== undefined ? [target] : [], id !== undefined ? { id } : {}, "setup");
    const variables = Object.entries(preset.variables);
    const reply = await call<ResolveEnvResponse>(DaemonCommand.ResolveEnv, {
        namesOnly: true,
        refs: variables.map(([, spec]) => ({ ...ref, field: spec.field, ...(spec.optional ? { optional: true } : {}) }))
    });
    const fields = Object.fromEntries(variables.map(([variable], index) => [variable, reply.refs[index].present === true]));
    const entry = reply.refs[0];

    // The path as typed when it is safe to print, else the entry's id (F1)
    const allowBatch = values["allow-batch"] === true;
    const line = shellFunction({ shell, preset: preset.name, program, entry: { path: target, id: entry.entry.id }, allowBatch });

    output(ctx, { preset: preset.name, shell, program, line, fields, vault: entry.vault, entry: entry.entry }, () => {
        console.log(line);
        // No title here: a shared vault's title could carry terminal control characters
        console.error(`Add the line above to ${STARTUP_FILES[shell]}, then open a new shell: ${program} then runs with the entry's values.`);
        const missing = Object.entries(fields).filter(([, present]) => !present).map(([variable]) => variable);
        if (missing.length > 0) console.error(`Not in the entry, so not set: ${missing.join(", ")}.`);
        if (preset.commands) console.error(`Only ${program} ${preset.commands.join(", ")} get the values; other commands run without them.`);
        if (preset.note) console.error(preset.note);
    });
}

export async function presetList(ctx: Context) {
    const presets = loadPresets().map(preset => ({
        name: preset.name,
        source: preset.source,
        programs: preset.programs,
        variables: Object.keys(preset.variables),
        ...(preset.commands ? { commands: preset.commands } : {})
    }));
    output(ctx, { presets }, () => {
        const width = Math.max(...presets.map(item => item.name.length)) + 2;
        for (const item of presets) {
            const programs = item.programs === null ? "any program" : item.programs.join(", ");
            const user = item.source === "user" ? " (yours)" : "";
            console.log(`${item.name.padEnd(width)}${programs}: ${item.variables.join(", ")}${user}`);
        }
    });
}
