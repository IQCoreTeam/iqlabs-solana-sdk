// Matches IQCoreTeam/iq-gateway#49 (src/routes/tpu.ts) and sol-quic-jet (src/relay.rs).
export const MAX_TPU_BLAST_BATCH = 512;
export const MAX_TPU_BLAST_BODY_BYTES = 4 * 1024 * 1024;
export const TPU_RELAY_TIMEOUT_MS = 15_000;

// JSON wrapper byte overhead for `{"txs":[]}`.
const JSON_WRAPPER_BYTES = 10;

function toAbortError(signal: AbortSignal): Error {
    if (signal.reason instanceof Error) {
        return signal.reason;
    }
    const err = new Error(
        typeof signal.reason === "string" && signal.reason.length > 0
            ? signal.reason
            : "The operation was aborted",
    );
    err.name = "AbortError";
    return err;
}

/**
 * Normalize a caller-provided TPU relay base or endpoint URL to `/tpu/blast`.
 * Accepts `http://` and `https://` origins only.
 */
export function resolveTpuBlastUrl(relayUrl: string): string {
    const trimmed = relayUrl.trim().replace(/\/+$/, "");
    if (!trimmed) {
        throw new Error("tpuRelayUrl must be a non-empty http(s) URL");
    }
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("tpuRelayUrl must use http:// or https://");
    }
    const path = parsed.pathname.replace(/\/+$/, "");
    if (path.endsWith("/tpu/blast")) {
        return `${parsed.origin}${path}`;
    }
    if (path.endsWith("/tpu")) {
        return `${parsed.origin}${path}/blast`;
    }
    return `${parsed.origin}${path}/tpu/blast`;
}

function parseRejectedIndices(
    body: Record<string, unknown>,
    batchLen: number,
): number[] | "all" | null {
    const list = Array.isArray(body.rejected_indices)
        ? body.rejected_indices
        : Array.isArray(body.rejected)
          ? body.rejected
          : null;

    if (list !== null) {
        if (list.length === 0) {
            return null;
        }
        const indices: number[] = [];
        for (const entry of list) {
            const idx =
                typeof entry === "number"
                    ? entry
                    : entry && typeof entry === "object"
                      ? (entry as {index?: unknown}).index
                      : undefined;
            if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= batchLen) {
                return "all";
            }
            indices.push(idx);
        }
        return Array.from(new Set(indices));
    }

    if (typeof body.rejected_index === "number") {
        const idx = body.rejected_index;
        if (!Number.isInteger(idx) || idx < 0 || idx >= batchLen) {
            return "all";
        }
        return [idx];
    }

    return null;
}

/**
 * POST signed raw transactions to an opt-in `/tpu/blast` relay endpoint using
 * `{"txs":["<base64>", ...]}` batches bounded by 512 txs and 4 MiB per request.
 *
 * Returns indices into `rawTxs` that were not accepted by the relay and should
 * fall back to standard RPC `sendRawTransaction`. Propagates caller abort via `signal`.
 */
export async function blastTpuRelayBatch(
    blastUrl: string,
    rawTxs: Uint8Array[],
    options?: {signal?: AbortSignal; timeoutMs?: number},
): Promise<{fallbackIndices: number[]; lastError?: Error}> {
    const signal = options?.signal;
    const timeoutMs = options?.timeoutMs ?? TPU_RELAY_TIMEOUT_MS;
    const fallbackIndices: number[] = [];
    let lastError: Error | undefined;

    if (rawTxs.length === 0) {
        return {fallbackIndices};
    }

    // Partition into sub-batches respecting both MAX_TPU_BLAST_BATCH and MAX_TPU_BLAST_BODY_BYTES.
    const subBatches: Array<{indices: number[]; txs: string[]}> = [];
    let currentIndices: number[] = [];
    let currentTxs: string[] = [];
    let currentBytes = JSON_WRAPPER_BYTES;

    for (let i = 0; i < rawTxs.length; i += 1) {
        const b64 = Buffer.from(rawTxs[i]).toString("base64");
        // Base64 is ASCII: quotes add 2 bytes, plus 1 byte comma when not the first element.
        const itemBytes = b64.length + 2 + (currentTxs.length > 0 ? 1 : 0);

        if (JSON_WRAPPER_BYTES + b64.length + 2 > MAX_TPU_BLAST_BODY_BYTES) {
            fallbackIndices.push(i);
            lastError = new Error("transaction exceeds TPU relay 4 MiB body limit");
            continue;
        }

        if (
            currentTxs.length > 0 &&
            (currentTxs.length >= MAX_TPU_BLAST_BATCH ||
                currentBytes + itemBytes > MAX_TPU_BLAST_BODY_BYTES)
        ) {
            subBatches.push({indices: currentIndices, txs: currentTxs});
            currentIndices = [];
            currentTxs = [];
            currentBytes = JSON_WRAPPER_BYTES;
        }

        currentIndices.push(i);
        currentTxs.push(b64);
        currentBytes += b64.length + 2 + (currentTxs.length > 1 ? 1 : 0);
    }
    if (currentTxs.length > 0) {
        subBatches.push({indices: currentIndices, txs: currentTxs});
    }

    for (const subBatch of subBatches) {
        if (signal?.aborted) {
            throw toAbortError(signal);
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const onCallerAbort = () => controller.abort();
        signal?.addEventListener("abort", onCallerAbort, {once: true});

        try {
            const response = await fetch(blastUrl, {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({txs: subBatch.txs}),
                signal: controller.signal,
            });

            const text = await response.text();
            if (!response.ok) {
                let detail = "";
                try {
                    const parsed = JSON.parse(text) as {error?: unknown; reason?: unknown};
                    const msg =
                        typeof parsed?.error === "string"
                            ? parsed.error
                            : typeof parsed?.reason === "string"
                              ? parsed.reason
                              : "";
                    if (msg) detail = `: ${msg}`;
                } catch {
                    // ignore non-JSON error body
                }
                lastError = new Error(`TPU relay HTTP ${response.status}${detail}`);
                fallbackIndices.push(...subBatch.indices);
                continue;
            }

            let parsed: unknown;
            try {
                parsed = JSON.parse(text);
            } catch {
                lastError = new Error("TPU relay returned invalid JSON");
                fallbackIndices.push(...subBatch.indices);
                continue;
            }

            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                lastError = new Error("TPU relay returned unexpected JSON payload");
                fallbackIndices.push(...subBatch.indices);
                continue;
            }

            const body = parsed as Record<string, unknown>;
            if (body.ok === false) {
                const msg =
                    typeof body.error === "string"
                        ? body.error
                        : typeof body.reason === "string"
                          ? body.reason
                          : "batch rejected";
                lastError = new Error(`TPU relay rejected batch: ${msg}`);
                fallbackIndices.push(...subBatch.indices);
                continue;
            }

            const deduped = typeof body.txs_deduped === "number" ? body.txs_deduped : 0;
            const zeroDispatched =
                typeof body.txs_blasted === "number" && body.txs_blasted === 0 && deduped === 0;
            const allStreamsFailed =
                body.streams_ok === 0 &&
                typeof body.streams_err === "number" &&
                body.streams_err > 0 &&
                deduped === 0;

            if (zeroDispatched || allStreamsFailed) {
                lastError = new Error("TPU relay dispatched 0 transactions");
                fallbackIndices.push(...subBatch.indices);
                continue;
            }

            const rejected = parseRejectedIndices(body, subBatch.indices.length);
            if (rejected === "all") {
                lastError = new Error("TPU relay reported rejected transactions");
                fallbackIndices.push(...subBatch.indices);
            } else if (rejected && rejected.length > 0) {
                lastError = new Error(`TPU relay rejected ${rejected.length} transaction(s)`);
                for (const localIdx of rejected) {
                    fallbackIndices.push(subBatch.indices[localIdx]);
                }
            }
        } catch (error) {
            if (signal?.aborted) {
                throw toAbortError(signal);
            }
            lastError = error instanceof Error ? error : new Error(String(error));
            fallbackIndices.push(...subBatch.indices);
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onCallerAbort);
        }
    }

    return {fallbackIndices, lastError};
}
