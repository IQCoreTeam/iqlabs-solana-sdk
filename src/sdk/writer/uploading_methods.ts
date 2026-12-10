import {BN, utils} from "@coral-xyz/anchor";
import {
    Connection,
    SystemProgram,
    Transaction,
    type PublicKey,
    type Signer,
    type VersionedTransactionResponse,
} from "@solana/web3.js";
import {decodeReaderInstruction} from "../reader/reader_utils";
import {
    createSessionInstruction,
    getSessionPda,
    postChunkInstruction,
    sendCodeInstruction,
    type InstructionBuilder,
} from "../../contract";
import {runWithConcurrency} from "../utils/concurrency";
import {rotateRpcConnection} from "../utils/connection_helper";
import {createRateLimiter} from "../utils/rate_limiter";
import {resolveSessionConfig, type SessionSpeedConfig, type SessionSpeedOption} from "../utils/session_speed";
import {shouldSendV1} from "../utils/tx_profile";
import type {SignerInput} from "../utils/wallet";
import {buildV1Transaction} from "./v1_tx";
import {blastTpuRelayBatch, MAX_TPU_BLAST_BATCH, resolveTpuBlastUrl} from "./tpu_relay";
import {sendTx, sendTxWithRetries} from "./writer_utils";

const resolveUploadConfig = (options?: { speed?: SessionSpeedOption }) => resolveSessionConfig(options?.speed);
//------------------------------------------------------------------------------------------------------------
export async function uploadLinkedList(
    connection: Connection,
    signer: SignerInput,
    builder: InstructionBuilder,
    user: PublicKey,
    codeAccount: PublicKey,
    chunks: string[],
    method: number,
    onProgress?: (percent: number) => void,
    options?: {speed?: SessionSpeedOption},
) {
    const totalChunks = chunks.length;
    let lastPercent = -1;
    if (onProgress) {
        onProgress(0);
        lastPercent = 0;
    }
    const config = resolveUploadConfig(options);
    const limiter = createRateLimiter(config.maxRps);
    let beforeTx = "Genesis";
    for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index];
        if (limiter) {
            await limiter.wait();
        }
        const ix = sendCodeInstruction(
            builder,
            {
                user,
                code_account: codeAccount,
                system_program: SystemProgram.programId,
            },
            {
                code: chunk,
                before_tx: beforeTx,
                method,
                decode_break: 0,
            },
        );
        beforeTx = await sendTx(connection, signer, ix);
        if (onProgress && totalChunks > 0) {
            const percent = Math.floor(((index + 1) / totalChunks) * 100);
            if (percent !== lastPercent) {
                lastPercent = percent;
                onProgress(percent);
            }
        }
    }
    return beforeTx;
}

export async function uploadSession(
    connection: Connection,
    signer: SignerInput,
    builder: InstructionBuilder,
    programId: PublicKey,
    user: PublicKey,
    userState: PublicKey,
    seq: bigint,
    chunks: string[],
    method: number,
    options?: {
        speed?: SessionSpeedOption;
        onProgress?: (percent: number) => void;
        tpuRelayUrl?: string;
        signal?: AbortSignal;
    },
) {
    const config = resolveUploadConfig(options);
    const totalChunks = chunks.length;
    let completed = 0;
    let lastPercent = -1;
    const onProgress = options?.onProgress;
    const reportProgress = (completedCount: number) => {
        completed = completedCount;
        if (!onProgress || totalChunks === 0) {
            return;
        }
        const percent = Math.floor((completed / totalChunks) * 100);
        if (percent !== lastPercent) {
            lastPercent = percent;
            onProgress(percent);
        }
    };
    reportProgress(0);
    // The program advances the session counter when a session is CREATED, so an
    // upload that stopped before its finalize leaves an open session one behind
    // `seq`. Resume it when every chunk that landed there belongs to this
    // payload. The reader takes the first chunk per index, so a session holding
    // anything else can never carry this payload; that one is left alone and a
    // new session is opened.
    let landedMap = new Map<number, string>();
    let resumed = false;
    if (seq > BigInt(0)) {
        const open = getSessionPda(user, seq - BigInt(1), programId);
        const openInfo = await connection.getAccountInfo(open);
        // SessionAccount after its 8-byte discriminator: bump u8, total_chunks
        // u32, status u8 (0 while open, 1 once finalized).
        if (openInfo && openInfo.data.length > 13 && openInfo.data[13] === 0) {
            const landed = await collectLandedChunks(connection, open, config, chunks, reportProgress);
            if (landed && landed.size > 0) {
                seq -= BigInt(1);
                landedMap = landed;
                resumed = true;
            }
        }
    }
    const session = getSessionPda(user, seq, programId);
    if (!resumed) {
        const createIx = createSessionInstruction(
            builder,
            {
                user,
                user_state: userState,
                session,
                system_program: SystemProgram.programId,
            },
            {seq: new BN(seq.toString())},
        );

        const firstIx = postChunkInstruction(
            builder,
            { user, session },
            {
                index: 0,
                chunk: chunks[0],
                method,
                decode_break: 0,
            }
        );

        // Session create must survive a genuine blockhash expiry on congested
        // RPCs; confirmLanded inside sendTx already absorbs false expiries.
        await sendTxWithRetries(connection, signer, [createIx, firstIx], false, 2, 1500);
        completed = 1;
    }

    const payloads = chunks
        .map((chunk, index) => ({chunk, index}))
        .filter((p) => (resumed ? !landedMap.has(p.index) : p.index > 0));
    completed = totalChunks - payloads.length;
    reportProgress(completed);
    const baseCompleted = completed;

    if (signer instanceof Object && "secretKey" in signer) {
        await uploadSessionBatch(
            connection,
            signer as Signer,
            builder,
            user,
            session,
            payloads,
            method,
            config,
            (landedCount) => reportProgress(baseCompleted + landedCount),
            {tpuRelayUrl: options?.tpuRelayUrl, signal: options?.signal},
        );
        return {session: session.toBase58(), seq};
    }

    const limiter = createRateLimiter(config.maxRps);
    await runWithConcurrency(payloads, config.maxConcurrencyUpload, async (payload) => {
        if (limiter) {
            await limiter.wait();
        }
        const ix = postChunkInstruction(
            builder,
            {user, session},
            {
                index: payload.index,
                chunk: payload.chunk,
                method,
                decode_break: 0,
            },
        );
        await sendTxWithRetries(connection, signer, ix, true);
        reportProgress(completed + 1);
    });

    return {session: session.toBase58(), seq};
}

/**
 * Keypair fast path for session chunks. A blockhash only lives ~60-90s, so
 * signing every chunk on one shared blockhash breaks when the send rate can't
 * push them all out before it expires — late chunks are born already expired.
 * Instead this signs and sends in windows sized to what maxRps can deliver
 * inside one blockhash's life: each window signs on a fresh blockhash, blasts
 * with skipPreflight, and rebroadcasts stragglers until they land or the
 * blockhash expires; unlanded chunks roll into the next window on a new
 * blockhash. Landing is tracked per chunk index via getSignatureStatuses
 * (searchTransactionHistory so a chunk confirmed early in a slow window isn't
 * missed once it ages out of the recent-status cache). Returns only once
 * every chunk has landed, so callers never finalize an incomplete session.
 */
async function uploadSessionBatch(
    connection: Connection,
    signer: Signer,
    builder: InstructionBuilder,
    user: PublicKey,
    session: PublicKey,
    payloads: Array<{chunk: string; index: number}>,
    method: number,
    config: SessionSpeedConfig,
    onLanded: (landedCount: number) => void,
    options?: {tpuRelayUrl?: string; signal?: AbortSignal},
) {
    const signal = options?.signal;
    const tpuBlastUrl = options?.tpuRelayUrl?.trim()
        ? resolveTpuBlastUrl(options.tpuRelayUrl)
        : undefined;
    const checkAborted = () => {
        if (!signal?.aborted) return;
        if (signal.reason instanceof Error) throw signal.reason;
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        throw err;
    };
    const sleepWithAbort = (ms: number) =>
        new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
                try {
                    checkAborted();
                } catch (err) {
                    reject(err);
                }
                return;
            }
            const onAbort = () => {
                clearTimeout(timer);
                try {
                    checkAborted();
                } catch (err) {
                    reject(err);
                }
            };
            const timer = setTimeout(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
            }, ms);
            signal?.addEventListener("abort", onAbort, {once: true});
        });

    checkAborted();
    const useV1 = await shouldSendV1(connection, signer);
    // reassigned by rotateRpcConnection when a configured failover pool exists
    let activeConnection = connection;
    const pending: Array<{chunk: string; index: number; raw: Buffer; signature: string; sent: boolean}> =
        payloads.map((payload) => ({
            ...payload,
            raw: Buffer.alloc(0),
            signature: "",
            sent: false, // the current signature has reached the RPC at least once
        }));

    const signOnFreshBlockhash = async (items: typeof pending) => {
        const {blockhash, lastValidBlockHeight} = await activeConnection.getLatestBlockhash();
        for (let n = 0; n < items.length; n++) {
            // Signing a full window is synchronous work; hand the thread back
            // now and then so a browser tab stays responsive through it.
            if (n > 0 && n % 10 === 0) {
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
            const item = items[n]!;
            item.sent = false;
            const ix = postChunkInstruction(
                builder,
                {user, session},
                {
                    index: item.index,
                    chunk: item.chunk,
                    method,
                    decode_break: 0,
                },
            );
            if (useV1) {
                // A block gives one writable account 12M compute units, counted by
                // what each transaction asks for, not what it uses. A chunk of
                // single-byte text uses about 6k; one with multi-byte characters
                // (Hangul, Cyrillic, emoji) up to 54k, for the program's UTF-8
                // check. Asking for what the chunk needs fits several times
                // more chunks of one session into a block than the default 200k.
                const units = Buffer.byteLength(item.chunk, "utf8") === item.chunk.length ? 15_000 : 80_000;
                const {raw, signature} = buildV1Transaction(signer, [ix], blockhash, units);
                item.raw = raw;
                item.signature = signature;
            } else {
                const tx = new Transaction({recentBlockhash: blockhash, feePayer: signer.publicKey}).add(ix);
                tx.sign(signer);
                item.raw = tx.serialize();
                item.signature = utils.bytes.bs58.encode(tx.signature as Buffer);
            }
        }
        return lastValidBlockHeight;
    };

    const limiter = createRateLimiter(config.maxRps);
    // When the current blockhash is too old to put another chunk on. A window
    // is sized for the configured rate, and an RPC that rate limits sends far
    // slower than that, so the clock decides how much of a window goes out.
    let sendUntil = 0;
    const blastViaRpc = (items: typeof pending) =>
        runWithConcurrency(items, config.maxConcurrencyUpload, async (item) => {
            if (signal?.aborted || Date.now() > sendUntil) {
                return;
            }
            const send = () => activeConnection.sendRawTransaction(item.raw, {skipPreflight: true});
            try {
                await (limiter ? limiter.paced(send) : send());
                item.sent = true;
            } catch (error) {
                // rebroadcast on the next poll
                if (/429|Too Many Requests/i.test(String(error))) {
                    limiter?.throttle();
                }
                activeConnection = rotateRpcConnection(activeConnection.rpcEndpoint) ?? activeConnection;
            }
        });

    const blast = async (items: typeof pending) => {
        if (items.length === 0) {
            return;
        }
        checkAborted();
        if (!tpuBlastUrl) {
            await blastViaRpc(items);
            return;
        }
        const {fallbackIndices} = await blastTpuRelayBatch(
            tpuBlastUrl,
            items.map((item) => item.raw),
            {signal},
        );
        const fallbackSet = new Set(fallbackIndices);
        items.forEach((item, idx) => {
            if (!fallbackSet.has(idx)) {
                item.sent = true;
            }
        });
        if (fallbackIndices.length > 0) {
            await blastViaRpc(fallbackIndices.map((idx) => items[idx]));
        }
    };

    const landed = new Set<number>();
    const markLanded = async (items: typeof pending) => {
        // getSignatureStatuses caps at 256 signatures per call
        for (let i = 0; i < items.length; i += 256) {
            const batch = items.slice(i, i + 256);
            const {value} = await activeConnection.getSignatureStatuses(
                batch.map((item) => item.signature),
                {searchTransactionHistory: true},
            );
            value.forEach((status, j) => {
                if (status && !status.err) {
                    landed.add(batch[j].index);
                }
            });
        }
    };

    // A window can take a long time to go out (1500 chunks on a rate-limited
    // RPC is minutes). Report what has landed while it is still sending, so the
    // caller sees progress throughout instead of one jump at the end. This is
    // progress only: a failed poll is ignored and the loop below stays the
    // authority on what landed.
    const sendReporting = async (items: typeof pending) => {
        let sending = true;
        const send = blast(items).finally(() => {
            sending = false;
        });
        while (sending) {
            await Promise.race([send, new Promise((resolve) => setTimeout(resolve, 3000))]);
            if (!sending) {
                break;
            }
            try {
                await markLanded(items.filter((item) => item.sent && !landed.has(item.index)));
                onLanded(landed.size);
            } catch {
                // the next poll, or the loop below, picks it up
            }
        }
        await send;
    };

    // Cap chunks per blockhash to what maxRps can push out before the ~60s
    // window closes, so no chunk is signed onto a blockhash that dies mid-send.
    const SEND_WINDOW_MS = 45_000;
    // Opt-in TPU relay blasts up to 512 txs per POST without RPC send rate limits.
    const rpcWindowSize = Math.max(1, Math.floor(config.maxRps * 30));
    const windowSize = tpuBlastUrl
        ? Math.max(rpcWindowSize, MAX_TPU_BLAST_BATCH)
        : rpcWindowSize;
    // Windows repeat until every chunk has landed. Nothing here decides the
    // upload is stuck: a slow RPC looks just like a dead one from a count of
    // what landed, and that guess stopped uploads that were moving. An RPC
    // that really fails says so on the blockhash and status calls, and that
    // error ends the upload.
    while (landed.size < pending.length) {
        checkAborted();
        const batch = pending.filter((item) => !landed.has(item.index)).slice(0, windowSize);
        const lastValidBlockHeight = await signOnFreshBlockhash(batch);
        sendUntil = Date.now() + SEND_WINDOW_MS;
        await sendReporting(batch);

        for (;;) {
            await sleepWithAbort(800);
            const missing = batch.filter((item) => !landed.has(item.index));
            await markLanded(missing);
            onLanded(landed.size);
            const stillMissing = batch.filter((item) => !landed.has(item.index));
            if (stillMissing.length === 0) {
                break;
            }
            // nothing in flight and too late to send: the rest needs a new blockhash
            if (Date.now() > sendUntil && !stillMissing.some((item) => item.sent)) {
                break;
            }
            // blockhash expired: roll the rest into the next window on a new one
            if ((await activeConnection.getBlockHeight()) > lastValidBlockHeight) {
                break;
            }
            await blast(stillMissing);
        }
    }
}
const extractPostChunks = (tx: VersionedTransactionResponse) => {
    const message = tx.transaction.message;
    const accountKeys = message.getAccountKeys();
    const out: Array<{index: number; chunk: string}> = [];
    for (const ix of message.compiledInstructions) {
        const decoded = decodeReaderInstruction(ix, accountKeys);
        if (decoded && decoded.name === "post_chunk") {
            const data = decoded.data as {index: number; chunk: string};
            out.push({index: data.index, chunk: data.chunk});
        }
    }
    return out;
};

/** Rebuild which chunk indexes already landed in an existing session by
 *  scanning its tx history (the same source the reader joins chunks from),
 *  paced by the active speed profile so a resume cannot rate-limit itself. */
async function collectLandedChunks(
    connection: Connection,
    session: PublicKey,
    config: SessionSpeedConfig,
    chunks: string[],
    onFound: (count: number) => void,
): Promise<Map<number, string> | null> {
    const map = new Map<number, string>();
    // set by the first landed chunk that is not part of `chunks`: the session
    // belongs to another payload, so the rest of the scan is not worth its calls
    let foreign = false;
    let pausedUntil = 0; // a rate-limit response holds every lookup until then
    const sigs: Array<{signature: string; err: unknown}> = [];
    let before: string | undefined;
    while (true) {
        const page = await connection.getSignaturesForAddress(session, {limit: 1000, before});
        if (page.length === 0) break;
        sigs.push(...page);
        if (page.length < 1000) break;
        before = page[page.length - 1]!.signature;
    }
    const limiter = createRateLimiter(config.maxRps);
    await runWithConcurrency(sigs.filter((s) => !s.err), config.maxConcurrency, async (s) => {
        if (foreign) {
            return;
        }
        if (limiter) {
            await limiter.wait();
        }
        // A rate-limited scan pauses every lookup together and asks again.
        // Giving up on a lookup would count a landed chunk as missing, and it
        // would be sent and paid for a second time.
        let tx = null;
        for (let attempt = 0; ; attempt++) {
            const pause = pausedUntil - Date.now();
            if (pause > 0) {
                await new Promise((resolve) => setTimeout(resolve, pause));
            }
            try {
                tx = await connection.getTransaction(s.signature, {maxSupportedTransactionVersion: 1});
                break;
            } catch (error) {
                if (attempt >= 12 || !/429|Too Many Requests/i.test(String(error))) {
                    throw error;
                }
                pausedUntil = Date.now() + Math.min(30000, 1000 * 2 ** attempt);
            }
        }
        if (!tx || tx.meta?.err) {
            return;
        }
        for (const c of extractPostChunks(tx)) {
            if (chunks[c.index] !== c.chunk) {
                foreign = true;
            }
            map.set(c.index, c.chunk);
        }
        // Reading a long session back takes minutes on a slow RPC; each chunk
        // found is one that will not be sent again, so it counts as progress.
        if (!foreign) {
            onFound(map.size);
        }
    });
    return foreign ? null : map;
}
