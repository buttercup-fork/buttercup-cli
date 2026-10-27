#!/usr/bin/env node

import { boot as bootDaemon } from "./daemon/index.js";
import { main } from "./cli/main.js";
import { markInstalledVersion } from "./library/config.js";

if (process.argv[2] === "--daemon") {
    bootDaemon().catch((err: Error) => {
        console.error(err);
        process.exit(1);
    });
} else {
    markInstalledVersion();
    main(process.argv.slice(2)).then(code => {
        process.exitCode = code;
    });
}
