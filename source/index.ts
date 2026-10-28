#!/usr/bin/env node

import { boot as bootDaemon } from "./daemon/index.js";
import { main } from "./cli/main.js";
import { CLEAR_HELPER_ARG, runClearHelper } from "./cli/clipboard.js";
import { markInstalledVersion } from "./library/config.js";

if (process.argv[2] === "--daemon") {
    bootDaemon().catch((err: Error) => {
        console.error(err);
        process.exit(1);
    });
} else if (process.argv[2] === CLEAR_HELPER_ARG && process.argv.length === 3) {
    // Started detached by bcup copy; it has no terminal, so failures end quietly
    runClearHelper().then(
        () => process.exit(0),
        () => process.exit(1)
    );
} else {
    markInstalledVersion();
    main(process.argv.slice(2)).then(code => {
        process.exitCode = code;
    });
}
