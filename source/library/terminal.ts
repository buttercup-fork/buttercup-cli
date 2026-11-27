// Text from a vault on the terminal (B-843). Titles, usernames, URLs and group names
// come from vaults that others can edit (a shared vault) or from imported files, so
// they can carry control characters: a terminal acts on those (it can set the
// clipboard, move the cursor or rewrite what is shown). Text output shows each one as
// a visible \xNN instead. --json output needs nothing: JSON.stringify escapes them.
// `get`, `otp` and `env show --reveal` print values on purpose and stay as they are.

/** C0 controls, DEL and C1 controls (C1 includes the 8-bit CSI and OSC) */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** The text with every control character shown as \xNN */
export function safeText(value: string): string {
    return value.replace(CONTROL, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
}
