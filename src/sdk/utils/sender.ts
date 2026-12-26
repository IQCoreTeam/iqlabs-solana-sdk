import type {Connection, SendOptions} from "@solana/web3.js";
import {getSenderUrl} from "./connection_helper";

const SENDER_TIMEOUT_MS = 10_000;

function toBase64(raw: Buffer | Uint8Array | Array<number>): string {
    if (Buffer.isBuffer(raw)) {
        return raw.toString("base64");
    }
    if (raw instanceof Uint8Array) {
        return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("base64");
    }
    return Buffer.from(raw).toString("base64");
}

async function sendViaSenderRpc(
    targetUrl: string,
    rawTransaction: Buffer | Uint8Array | Array<number>,
    options?: SendOptions,
): Promise<string | null> {
    if (typeof globalThis.fetch !== "function") {
        return null;
    }
    const config: Record<string, unknown> = {encoding: "base64"};
    if (options?.skipPreflight !== undefined) config.skipPreflight = options.skipPreflight;
    if (options?.preflightCommitment !== undefined) config.preflightCommitment = options.preflightCommitment;
    if (options?.maxRetries !== undefined) config.maxRetries = options.maxRetries;
    if (options?.minContextSlot !== undefined) config.minContextSlot = options.minContextSlot;

    const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), SENDER_TIMEOUT_MS) : undefined;
    try {
        const response = await globalThis.fetch(targetUrl, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "sendTransaction",
                params: [toBase64(rawTransaction), config],
            }),
            ...(controller ? {signal: controller.signal} : {}),
        });
        if (!response.ok) {
            void response.body?.cancel?.().catch(() => undefined);
            return null;
        }
        const payload = (await response.json()) as {result?: unknown; error?: unknown} | null;
        if (
            payload &&
            typeof payload === "object" &&
            payload.error == null &&
            typeof payload.result === "string" &&
            payload.result.trim().length > 0
        ) {
            return payload.result;
        }
        return null;
    } catch {
        return null;
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}

/**
 * Send a serialized transaction through `IQLABS_SENDER_URL` (or
 * `NEXT_PUBLIC_IQLABS_SENDER_URL`) when configured. When unset or on any
 * sender failure, falls back directly to `connection.sendRawTransaction`.
 */
export async function sendRawTransactionWithSender(
    connection: Connection,
    rawTransaction: Buffer | Uint8Array | Array<number>,
    options?: SendOptions,
): Promise<string> {
    const targetUrl = getSenderUrl();
    if (!targetUrl) {
        return connection.sendRawTransaction(rawTransaction, options);
    }
    const signature = await sendViaSenderRpc(targetUrl, rawTransaction, options);
    if (signature !== null) {
        return signature;
    }
    return connection.sendRawTransaction(rawTransaction, options);
}
