// reading_methods.ts scope notes (comments only)
// - Shared low-level read helpers used by reading_flow.ts.
// - Keep logic here; reading_flow.ts just describes the path.
//
// ReadOption
// - freshness: "fresh" | "recent" | "archive"
//
// 1) readSessionResult(sessionPubkey, readOption, speed?)
//    Input:
//      - sessionPubkey: string (base58)
//      - readOption: ReadOption
//      - speed?: SessionSpeedOption
//    Output:
//      - { result }
//    Steps:
//      - fetch/validate session account (discriminator/owner/size)
//      - collect session chunk txs (listSessionChunks)
//      - decode post_chunk args: seq, index, chunk, method, decode_break
//      - sort by index, reconstruct result
//      - return result
//    Notes:
//      - method/decode_break rules follow transaction.provider.ts
//
// 2) readLinkedListResult(tailTx, readOption)
//    Input:
//      - tailTx: string (tx signature)
//      - readOption: { freshness?: "fresh" | "recent" }
//    Output:
//      - { result }
//    Steps:
//      - ensure tailTx is a send_code tail (validate here if needed)
//      - walk send_code chain: decode { code, before_tx }
//      - accumulate chunks until "Genesis"
//      - reverse and reconstruct result
//      - return result
//    Notes:
//      - RPC choice: <=24h -> zeroblock, else -> helius

import {type Connection, PublicKey, type VersionedTransactionResponse} from "@solana/web3.js";

import {getReaderConnection, getRpcUrl} from "../utils/connection_helper";
import {runWithConcurrency} from "../utils/concurrency";
import {createRateLimiter} from "../utils/rate_limiter";
import {resolveSessionConfig, type SessionSpeedOption} from "../utils/session_speed";
import {decodeReaderInstruction} from "./reader_utils";
import {ReadBudget, ReadLimitError} from "./read_limits";

const extractAnchorInstruction = (
    tx: VersionedTransactionResponse,
    expectedName: string,
) => {
    const message = tx.transaction.message;
    const accountKeys = message.getAccountKeys();

    for (const ix of message.compiledInstructions) {
        const decoded = decodeReaderInstruction(ix, accountKeys);
        if (!decoded) {
            continue;
        }
        if (decoded.name === expectedName) {
            return decoded.data as Record<string, unknown>;
        }
    }
    return null;
};

const extractPostChunk = (tx: VersionedTransactionResponse) => {
    const message = tx.transaction.message;
    const accountKeys = message.getAccountKeys();
    const chunks: Array<{ index: number; chunk: string }> = [];

    for (const ix of message.compiledInstructions) {
        const decoded = decodeReaderInstruction(ix, accountKeys);
        if (decoded && decoded.name === "post_chunk") {
            const data = decoded.data as { index: number; chunk: string };
            chunks.push({index: data.index, chunk: data.chunk});
        }
    }

    return chunks;
};

const extractSendCode = (tx: VersionedTransactionResponse) => {
    const data = extractAnchorInstruction(tx, "send_code") as
        | { code: string; before_tx: string }
        | null;
    if (!data) {
        return null;
    }
    return {code: data.code, beforeTx: data.before_tx};
};

// Signer pubkeys of a tx (first numRequiredSignatures static keys). Used to keep
// only chunks posted by the inscription's own writer.
const txSignerSet = (tx: VersionedTransactionResponse): Set<string> => {
    const message = tx.transaction.message as unknown as {
        header?: { numRequiredSignatures?: number };
        staticAccountKeys?: Array<{ toBase58(): string }>;
    };
    const n = message.header?.numRequiredSignatures ?? 0;
    const keys = message.staticAccountKeys ?? [];
    const signers = new Set<string>();
    for (let i = 0; i < n && i < keys.length; i += 1) {
        signers.add(keys[i].toBase58());
    }
    return signers;
};

function joinSessionChunks(chunks: Map<number, string>, expectedTotalChunks?: number): string {
    const ordered = Array.from(chunks.entries()).sort(([a], [b]) => a - b);
    if (
        ordered.length === 0 ||
        (expectedTotalChunks !== undefined && ordered.length !== expectedTotalChunks) ||
        ordered.some(([index], position) => index !== position)
    ) {
        throw new Error("incomplete session: missing or unexpected chunks");
    }
    return ordered.map(([, chunk]) => chunk).join("");
}

// bs58 decodes in time quadratic in the input: a 3.6 KB chunk costs about 14 ms,
// so a file of tens of thousands of chunks holds its thread for minutes. This
// folds eight digits at a time into one big integer and is linear in practice
// (about 0.3 ms per chunk), with the same bytes out.
const B58_DIGIT = new Int8Array(128).fill(-1);
[..."123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"].forEach((c, i) => { B58_DIGIT[c.charCodeAt(0)] = i; });
function decodeBase58(text: string): Buffer {
    let zeros = 0;
    while (zeros < text.length && text[zeros] === "1") zeros += 1;
    let value = 0n;
    for (let at = zeros; at < text.length; at += 8) { // 58^8 stays an exact double
        const end = Math.min(at + 8, text.length);
        let part = 0;
        for (let i = at; i < end; i += 1) {
            const digit = B58_DIGIT[text.charCodeAt(i)] ?? -1;
            if (digit < 0) throw new Error("invalid base58 character");
            part = part * 58 + digit;
        }
        value = value * BigInt(58 ** (end - at)) + BigInt(part);
    }
    const hex = value.toString(16);
    return Buffer.concat([
        Buffer.alloc(zeros),
        value === 0n ? Buffer.alloc(0) : Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex"),
    ]);
}

const GTFA_MAX_PAGE_ATTEMPTS = 4;
const GTFA_BASE_RETRY_MS = 250;

function gtfaRetryDelayMs(res: Response | null, attempt: number): number {
    const header = res?.headers?.get?.("retry-after");
    if (header) {
        const secs = Number(header);
        if (Number.isFinite(secs) && secs >= 0) return Math.min(5000, Math.round(secs * 1000));
    }
    return Math.min(4000, GTFA_BASE_RETRY_MS * 2 ** (attempt - 1));
}

function isRetryableGtfaStatus(status: number): boolean {
    return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

async function fetchGtfaPage(
    rpcUrl: string,
    sessionPubkey: string,
    paginationToken?: string,
    limit = 100,
): Promise<{ data: VersionedTransactionResponse[]; paginationToken?: string } | null> {
    const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTransactionsForAddress",
        params: [sessionPubkey, {
            limit,
            transactionDetails: "full",
            maxSupportedTransactionVersion: 1,
            ...(paginationToken ? {paginationToken} : {}),
        }],
    });
    for (let attempt = 1; attempt <= GTFA_MAX_PAGE_ATTEMPTS; attempt++) {
        try {
            const res = await fetch(rpcUrl, {
                method: "POST",
                headers: {"Content-Type": "application/json"},
                body,
            });
            if (!res.ok) {
                if (isRetryableGtfaStatus(res.status) && attempt < GTFA_MAX_PAGE_ATTEMPTS) {
                    await new Promise((resolve) => setTimeout(resolve, gtfaRetryDelayMs(res, attempt)));
                    continue;
                }
                return null;
            }
            const json = await res.json() as {
                result?: { data?: VersionedTransactionResponse[]; paginationToken?: string };
                error?: { code?: number; message?: string };
            };
            if (json.error) {
                const code = json.error.code;
                const retryableRpc = code === -32005 || code === 429 || code === -32016;
                if (retryableRpc && attempt < GTFA_MAX_PAGE_ATTEMPTS) {
                    await new Promise((resolve) => setTimeout(resolve, gtfaRetryDelayMs(null, attempt)));
                    continue;
                }
                return null;
            }
            return {
                data: json.result?.data ?? [],
                paginationToken: json.result?.paginationToken,
            };
        } catch {
            if (attempt < GTFA_MAX_PAGE_ATTEMPTS) {
                await new Promise((resolve) => setTimeout(resolve, gtfaRetryDelayMs(null, attempt)));
                continue;
            }
            return null;
        }
    }
    return null;
}

// bulk session read via helius getTransactionsForAddress - returns null if unavailable
async function readSessionViaGtfa(
    sessionPubkey: string,
    onProgress?: (percent: number) => void,
    expectedTotalChunks?: number,
    writer?: string,
    rpcUrlOverride?: string,
    budget = new ReadBudget(),
): Promise<{ result: string } | null> {
    const rpcUrl = rpcUrlOverride !== undefined ? rpcUrlOverride : getRpcUrl();
    if (!rpcUrl.includes("helius-rpc.com") && !rpcUrl.includes("helius.dev")) return null;
    if (onProgress) onProgress(0);

    const {instructionCoder} = (await import("./reader_context")).readerContext;
    const programId = (await import("../../contract")).DEFAULT_ANCHOR_PROGRAM_ID;

    const chunkMap = new Map<number, string>();
    let validExpectedCount = 0;
    let totalSeenTxs = 0;
    let paginationToken: string | undefined;
    // Decoding runs page-by-page in short slices so large sessions do not buffer
    // thousands of raw JSON tx objects in memory or starve the event loop.
    let sliceStart = Date.now();

    while (true) {
        const pageSize = budget.pageSize(100);
        const page = await fetchGtfaPage(rpcUrl, sessionPubkey, paginationToken, pageSize);
        if (!page) return null;
        const data = page.data;
        if (data.length === 0) break;
        budget.addTransactions(data.length);
        totalSeenTxs += data.length;

        for (let i = 0; i < data.length; i++) {
            if (Date.now() - sliceStart > 10) {
                await new Promise((resolve) => setTimeout(resolve, 4));
                sliceStart = Date.now();
            }
            const tx = data[i] as any;
            if (tx?.meta?.err) continue;
            const msg = tx?.transaction?.message;
            if (!msg) continue;
            const staticKeys: string[] = (msg.accountKeys ?? msg.staticAccountKeys ?? []).map((k: any) =>
                typeof k === "string" ? k : (k?.pubkey ?? k?.toBase58?.() ?? ""),
            );
            if (writer) {
                const nSig = msg.header?.numRequiredSignatures ?? 0;
                if (!new Set(staticKeys.slice(0, nSig)).has(writer)) continue;
            }
            const loaded = tx.meta?.loadedAddresses;
            const keys: string[] = loaded
                ? [...staticKeys, ...(loaded.writable ?? []), ...(loaded.readonly ?? [])]
                : staticKeys;
            for (const ix of msg.instructions ?? msg.compiledInstructions ?? []) {
                if (keys[ix.programIdIndex] !== programId) continue;
                try {
                    const decoded = instructionCoder.decode(decodeBase58(ix.data));
                    if (decoded?.name === "post_chunk") {
                        const d = decoded.data as { index: number; chunk: string };
                        budget.addChunk(d.chunk);
                        const isNew = !chunkMap.has(d.index);
                        chunkMap.set(d.index, d.chunk);
                        if (
                            isNew &&
                            expectedTotalChunks !== undefined &&
                            d.index >= 0 &&
                            d.index < expectedTotalChunks
                        ) {
                            validExpectedCount += 1;
                        }
                    }
                } catch (error) {
                    if (error instanceof ReadLimitError) throw error;
                }
            }
        }

        if (onProgress && expectedTotalChunks && expectedTotalChunks > 0) {
            onProgress(Math.min(99, Math.floor((validExpectedCount / expectedTotalChunks) * 100)));
        }

        // Stop early once every expected chunk 0..N-1 has been decoded cleanly.
        if (
            expectedTotalChunks !== undefined &&
            validExpectedCount === expectedTotalChunks &&
            chunkMap.size === expectedTotalChunks
        ) {
            break;
        }

        const nextToken = page.paginationToken;
        if (!nextToken || nextToken === paginationToken) break;
        paginationToken = nextToken;
    }

    if (totalSeenTxs === 0 || chunkMap.size === 0) return null;
    const result = joinSessionChunks(chunkMap, expectedTotalChunks);
    if (onProgress) onProgress(100);
    return {result};
}

export async function readSessionResult(
    sessionPubkey: string,
    readOption: { freshness?: "fresh" | "recent" | "archive" },
    speed?: SessionSpeedOption,
    onProgress?: (percent: number) => void,
    writer?: string,
    connection?: Connection,
    budget = new ReadBudget(),
): Promise<{ result: string }> {
    const conn = connection ?? getReaderConnection(readOption.freshness);
    const sessionKey = new PublicKey(sessionPubkey);
    const info = await conn.getAccountInfo(sessionKey);
    if (!info) {
        throw new Error("session account not found");
    }
    // SessionAccount layout: 8 discriminator + u8 bump + u32 LE total_chunks + u8 status.
    // finalize_bundle stores the authoritative chunk count; unfinalized sessions keep 0.
    const expectedTotalChunks =
        info.data[13] === 1 ? info.data.readUInt32LE(9) : undefined;

    if (expectedTotalChunks !== undefined) budget.checkChunkCount(expectedTotalChunks);

    // try bulk read first, fall back to sequential
    const bulk = await readSessionViaGtfa(
        sessionPubkey,
        onProgress,
        expectedTotalChunks,
        writer,
        connection ? (connection.rpcEndpoint ?? "") : undefined,
        budget,
    );
    if (bulk) return bulk;
    const signatures = [];
    let before: string | undefined;
    //TODO make this pagination well if we need to pagination, or make this bringing all function to the helper function and reuse for needs
    while (true) {
        const pageSize = budget.pageSize(1000);
        const page = await conn.getSignaturesForAddress(sessionKey, {
            limit: pageSize,
            before,
        });
        if (page.length === 0) {
            break;
        }
        budget.addTransactions(page.length);
        signatures.push(...page);
        if (page.length < pageSize) {
            break;
        }
        const nextBefore = page[page.length - 1]?.signature;
        if (!nextBefore || nextBefore === before) {
            break;
        }
        before = nextBefore;
    }
    const chunkMap = new Map<number, string>();
    const sessionConfig = resolveSessionConfig(speed);
    const limiter = createRateLimiter(sessionConfig.maxRps);
    const maxConcurrency = sessionConfig.maxConcurrency;
    const totalSignatures = signatures.length;
    let completed = 0;
    let lastPercent = -1;
    if (onProgress) {
        onProgress(0);
        lastPercent = 0;
    }

    await runWithConcurrency(signatures, maxConcurrency, async (entry) => {
        budget.assertActive();
        if (limiter) {
            await limiter.wait();
        }
        budget.assertActive();
        const tx = await conn.getTransaction(entry.signature, {
            maxSupportedTransactionVersion: 1,
        });

        if (!tx || tx.meta?.err) {
            return;
        }
        if (writer && !txSignerSet(tx).has(writer)) {
            return;
        }
        const chunks = extractPostChunk(tx);
        for (const chunk of chunks) {
            budget.addChunk(chunk.chunk);
            chunkMap.set(chunk.index, chunk.chunk);
        }
        completed += 1;
        if (onProgress && totalSignatures > 0) {
            const percent = Math.floor((completed / totalSignatures) * 100);
            if (percent !== lastPercent) {
                lastPercent = percent;
                onProgress(percent);
            }
        }
    });
    if (chunkMap.size === 0) {
        throw new Error("no session chunks found");
    }
    const result = joinSessionChunks(chunkMap, expectedTotalChunks);
    if (onProgress && totalSignatures > 0 && lastPercent < 100) {
        onProgress(100);
    }

    return {result};
}

export async function readLinkedListResult(
    tailTx: string,
    readOption: { freshness?: "fresh" | "recent" | "archive" },
    onProgress?: (percent: number) => void,
    expectedTotalChunks?: number,
    connection?: Connection,
    budget = new ReadBudget(),
): Promise<{ result: string }> {
    const conn = connection ?? getReaderConnection(readOption.freshness);
    const chunks: string[] = [];
    const visited = new Set<string>();
    let cursor = tailTx;
    const totalChunks = expectedTotalChunks ?? 0;
    if (expectedTotalChunks !== undefined) budget.checkChunkCount(expectedTotalChunks);
    let processed = 0;
    let lastPercent = -1;
    if (onProgress) {
        onProgress(0);
        lastPercent = 0;
    }

    while (cursor && cursor !== "Genesis") {
        if (visited.has(cursor)) {
            throw new Error("linked list loop detected");
        }
        budget.checkChunkCount(chunks.length + 1);
        budget.addTransactions(1);
        visited.add(cursor);

        const tx = await conn.getTransaction(cursor, {
            maxSupportedTransactionVersion: 1,
        });
        if (!tx) {
            throw new Error("linked list transaction not found");
        }

        const decoded = extractSendCode(tx);
        if (!decoded) {
            throw new Error("send_code instruction not found");
        }

        budget.addChunk(decoded.code);
        chunks.push(decoded.code);
        processed += 1;
        if (onProgress && totalChunks > 0) {
            const percent = Math.min(
                100,
                Math.floor((processed / totalChunks) * 100),
            );
            if (percent !== lastPercent) {
                lastPercent = percent;
                onProgress(percent);
            }
        }
        cursor = decoded.beforeTx;
    }
    if (onProgress && lastPercent < 100) {
        onProgress(100);
    }

    return {result: chunks.reverse().join("")};
}
