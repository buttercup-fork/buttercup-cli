import { readFile, writeFile } from "node:fs/promises";
import { StorageInterface } from "buttercup";

export class FileStorageInterface extends StorageInterface {
    path: string;

    constructor(filename: string) {
        super();
        this.path = filename;
    }

    async getAllKeys(): Promise<Array<string>> {
        const content = await this._getContent();
        return content ? Object.keys(content) : [];
    }

    async getValue(name: string): Promise<string | null> {
        const content = await this._getContent();
        return content && typeof content[name] !== "undefined" ? content[name] : null;
    }

    async removeKey(name: string): Promise<void> {
        let content = await this._getContent();
        if (!content) {
            content = {};
        }
        delete content[name];
        await writeFile(this.path, JSON.stringify(content));
    }

    async setValue(name: string, value: string): Promise<void> {
        let content = await this._getContent();
        if (!content) {
            content = {};
        }
        content[name] = value;
        await writeFile(this.path, JSON.stringify(content));
    }

    async _getContent(): Promise<Record<string, string> | null> {
        try {
            const raw = await readFile(this.path, "utf8");
            return JSON.parse(raw) as Record<string, string>;
        } catch {
            return null;
        }
    }
}
