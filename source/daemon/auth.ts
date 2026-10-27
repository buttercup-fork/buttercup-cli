import { NextFunction, Request, Response } from "express";
import { getKeys } from "../library/keys.js";
import { decryptContent } from "../library/encryption.js";
import { DaemonRequest } from "../types.js";

export async function handleAuth(req: Request, res: Response, next: NextFunction) {
    // Express 5 leaves the body undefined (Express 4: {}) when it is not text/plain;
    // either way decryption fails and the request gets a 401, as before
    const encryptedContent = req.body as string;
    const keys = await getKeys();
    let rawPayload: string;
    try {
        rawPayload = await decryptContent(encryptedContent, keys);
    } catch {
        res.status(401).send("Unauthorized");
        return;
    }
    try {
        req.body = JSON.parse(rawPayload) as DaemonRequest;
    } catch {
        res.status(400).send("Bad request");
        return;
    }
    next();
}
