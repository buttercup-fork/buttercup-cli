// Password generator (step 3b): node:crypto only. randomInt draws without modulo bias.
import { randomInt } from "node:crypto";

export const MIN_LENGTH = 8;
export const MAX_LENGTH = 1024;
export const DEFAULT_LENGTH = 32;

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
/** No space, quotes, backslash or backtick: the password stays easy to paste into a shell or a config file */
const SYMBOLS = "!#$%&()*+,-./:;<=>?@[]^_{|}~";

const pick = (chars: string) => chars[randomInt(chars.length)];

/** A password with at least one character from each class, the rest from all of them, shuffled */
export function generatePassword(length: number, symbols: boolean): string {
    if (!Number.isInteger(length) || length < MIN_LENGTH || length > MAX_LENGTH) {
        throw new RangeError(`length must be ${MIN_LENGTH} to ${MAX_LENGTH}`);
    }
    const classes = symbols ? [UPPER, LOWER, DIGITS, SYMBOLS] : [UPPER, LOWER, DIGITS];
    const all = classes.join("");
    const chars = classes.map(pick);
    while (chars.length < length) chars.push(pick(all));
    // Fisher-Yates
    for (let i = chars.length - 1; i > 0; i -= 1) {
        const j = randomInt(i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join("");
}
