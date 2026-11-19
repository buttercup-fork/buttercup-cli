export const CONFIG_PACKAGE_NAME = "buttercup-cli";
export const DAEMON_EXIT_ALREADY_RUNNING = 152;
export const DAEMON_EXIT_NO_TTL = 151;
/** File in the config folder that tells the cli where the daemon is: { pid, port, token } */
export const DAEMON_FILE_NAME = "daemon.json";
/** File in the config folder mapping docker registries to entry ids (B-805), user-only */
export const HELPERS_FILE_NAME = "helpers.json";
/** Largest request body the daemon reads */
export const DAEMON_MAX_BODY = 1024 * 1024;
/** Domain separation for the daemon's proof that it holds the token */
export const DAEMON_PROOF_PREFIX = "bcup-cli-daemon-proof:";
export const DAEMON_CHALLENGE_HEADER = "x-bcup-challenge";
export const DAEMON_PROOF_HEADER = "x-bcup-proof";
/** Checking that the daemon is there (GET / with a challenge) */
export const DAEMON_PROBE_TIMEOUT = 2000;
/** A command: unlocking or creating a vault derives keys, so allow time */
export const DAEMON_REQUEST_TIMEOUT = 30000;
