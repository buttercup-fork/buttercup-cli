#!/usr/bin/env node
// docker runs this for the registries mapped to "bcup" in ~/.docker/config.json
// credHelpers (B-805); the action is the only argument, the input comes on stdin.
import { dockerCredential } from "../cli/helpers.js";

dockerCredential(process.argv[2]).then(
    code => {
        process.exitCode = code;
    },
    () => {
        // No details: an unexpected error must not print anything it read
        process.stdout.write("bcup: the credential helper failed\n");
        process.exitCode = 1;
    }
);
