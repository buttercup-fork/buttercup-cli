import os from "node:os";
import path from "node:path";
import ConfigStore from "configstore";
import { CONFIG_PACKAGE_NAME } from "../symbols.js";
import { getPackageInfo } from "./package.js";

const CONFIG_DEFAULTS = {
    daemon: {
        ttl: "10m"
    }
};

let __config: ConfigStore;

function getConfig(): ConfigStore {
    if (!__config) {
        __config = new ConfigStore(CONFIG_PACKAGE_NAME, CONFIG_DEFAULTS);
    }
    return __config;
}

export function getConfigDirectory(): string {
    return path.join(os.homedir(), ".buttercup/cli");
}

export function getDaemonTTL(): string {
    return getConfig().get("daemon.ttl") as string;
}

export function markInstalledVersion() {
    const { version } = getPackageInfo();
    const config = getConfig();
    if (!config.get("installed.version")) {
        config.set("installed.version", version);
        config.set("installed.date", (new Date()).toISOString());
    }
}
