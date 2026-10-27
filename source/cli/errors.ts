import { ErrorCode } from "../types.js";

/** Exit codes (C-058): 0 ok, 1 error, 2 usage, 3 not found, 4 locked, 5 ambiguous */
const EXIT_CODES: Record<ErrorCode, number> = {
    [ErrorCode.Error]: 1,
    [ErrorCode.Exists]: 1,
    [ErrorCode.Usage]: 2,
    [ErrorCode.NotFound]: 3,
    [ErrorCode.Locked]: 4,
    [ErrorCode.Ambiguous]: 5
};

export class CliError extends Error {
    code: ErrorCode;
    /** Print the usage text after the message */
    showUsage: boolean;

    constructor(code: ErrorCode, message: string, showUsage = false) {
        super(message);
        this.code = code;
        this.showUsage = showUsage;
    }

    get exitCode(): number {
        return EXIT_CODES[this.code];
    }
}

export const usageError = (message: string, showUsage = false) => new CliError(ErrorCode.Usage, message, showUsage);
