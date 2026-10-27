import { readFileSync } from "node:fs";

export interface PackageInfo {
    name: string;
    version: string;
}

let __packageInfo: PackageInfo | null = null;

/** The cli's package.json (two folders up from this file, in source/ and in dist/) */
export function getPackageInfo(): PackageInfo {
    if (!__packageInfo) {
        const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
        __packageInfo = JSON.parse(raw) as PackageInfo;
    }
    return __packageInfo;
}
