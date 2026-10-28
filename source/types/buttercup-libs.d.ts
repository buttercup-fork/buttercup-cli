// The importer and exporter forks are plain JavaScript: only what the cli calls
declare module "@buttercup/importer" {
    import { Vault } from "buttercup";

    export interface Importer {
        export(): Promise<Vault>;
    }

    export interface ImporterClass {
        loadFromFile(filename: string): Promise<Importer>;
    }

    export const BitwardenImporter: ImporterClass;
    export const ButtercupCSVImporter: ImporterClass;
    export const CSVImporter: ImporterClass;
    export const KeePass2XMLImporter: ImporterClass;
    export const KeePassXCCSVImporter: ImporterClass;
    export const KeeperSecurityImporter: ImporterClass;
    export const LastPassImporter: ImporterClass;
    export const OnePasswordImporter: ImporterClass;
    export const OnePassword1PUXImporter: ImporterClass;
}

declare module "@buttercup/exporter" {
    import { Vault } from "buttercup";

    export function exportVaultToCSV(vault: Vault): Promise<string>;
}
