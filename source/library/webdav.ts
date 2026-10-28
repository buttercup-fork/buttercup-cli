// WebDAV vault addresses (step 4a, C-059). One URL names the vault file; it is split
// into the server (endpoint) and the file's path for core. The cli checks it before
// asking for passwords and the daemon checks it again before anything is sent.

// Hosts where plain http stays on this computer. Same rule as core's WebDAVDatasource
// and desktop (B-684, C-044): keep them in step
const LOOPBACK_HOST = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

export interface WebDAVLocation {
    endpoint: string;
    path: string;
    insecure: boolean;
}

/** Whether a vault argument is a WebDAV address rather than a file */
export function isWebDAVArgument(value: string): boolean {
    return /^https?:\/\//i.test(value);
}

/** Splits a vault URL; throws an Error with a message for the user when it is not usable */
export function parseWebDAVURL(value: string): WebDAVLocation {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new Error("Not a valid URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new Error("A WebDAV URL starts with https:// (or http://)");
    }
    if (url.username !== "" || url.password !== "") {
        // Arguments are visible to other users of this computer
        throw new Error("Leave the username and password out of the URL: use --username, and the password is asked");
    }
    if (url.search !== "" || url.hash !== "") {
        throw new Error("A WebDAV URL must not have a query (?) or a fragment (#)");
    }
    let filePath: string;
    try {
        filePath = decodeURIComponent(url.pathname);
    } catch {
        throw new Error("The URL's path is not valid percent-encoding");
    }
    if (filePath === "/" || filePath.endsWith("/")) {
        throw new Error("The URL must name the vault file, as in https://host/folder/vault.bcup");
    }
    return {
        endpoint: url.origin,
        path: filePath,
        insecure: url.protocol === "http:" && !LOOPBACK_HOST.test(url.hostname)
    };
}

export const INSECURE_MESSAGE =
    "Plain http to another computer sends the WebDAV password and the vault unencrypted: use https://, or add --allow-http to accept that";
