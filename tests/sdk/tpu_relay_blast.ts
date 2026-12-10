import assert from "node:assert/strict";
import http from "node:http";
import type {AddressInfo} from "node:net";
import {Connection, Keypair, PublicKey} from "@solana/web3.js";
import {createInstructionBuilder, PROGRAM_ID} from "../../src/contract";
import {uploadSession} from "../../src/sdk/writer/uploading_methods";
import {
    blastTpuRelayBatch,
    MAX_TPU_BLAST_BATCH,
    resolveTpuBlastUrl,
} from "../../src/sdk/writer/tpu_relay";

const IDL = require("../../idl/code_in.json");
const builder = createInstructionBuilder(IDL, PROGRAM_ID);
const signer = Keypair.fromSeed(new Uint8Array(32).fill(7));
const user = signer.publicKey;
const userState = Keypair.fromSeed(new Uint8Array(32).fill(8)).publicKey;

type RecordedBlastRequest = {
    method: string;
    url: string;
    contentType: string | undefined;
    bodyText: string;
    json: {txs?: unknown};
};

async function startMockRelay(
    handler: (
        req: RecordedBlastRequest,
        res: http.ServerResponse,
    ) => void | Promise<void>,
) {
    const requests: RecordedBlastRequest[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", async () => {
            const bodyText = Buffer.concat(chunks).toString("utf8");
            let json: {txs?: unknown} = {};
            try {
                json = JSON.parse(bodyText);
            } catch {
                // keep empty object if non-JSON
            }
            const record: RecordedBlastRequest = {
                method: req.method ?? "",
                url: req.url ?? "",
                contentType: req.headers["content-type"],
                bodyText,
                json,
            };
            requests.push(record);
            await handler(record, res);
        });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const {port} = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const close = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    return {baseUrl, requests, close};
}

function createMockConnection() {
    const rpcRawSends: Buffer[] = [];
    const blockhash = Keypair.fromSeed(new Uint8Array(32).fill(9)).publicKey.toBase58();
    const fakeConnection = {
        rpcEndpoint: "http://127.0.0.1:0",
        getAccountInfo: async () => null,
        getLatestBlockhash: async () => ({blockhash, lastValidBlockHeight: 1000}),
        getBlockHeight: async () => 100,
        confirmTransaction: async () => ({value: {err: null}}),
        sendRawTransaction: async (raw: Buffer, opts?: {skipPreflight?: boolean}) => {
            // Only record batch chunk sends ({skipPreflight: true}); ignore the initial createSession tx.
            if (opts?.skipPreflight) {
                rpcRawSends.push(Buffer.from(raw));
            }
            return `rpc-sig-${rpcRawSends.length}`;
        },
        getSignatureStatuses: async (sigs: string[]) => ({
            value: sigs.map(() => ({err: null, confirmationStatus: "confirmed"})),
        }),
    } as unknown as Connection;

    return {connection: fakeConnection, rpcRawSends};
}

function testUrlNormalization() {
    assert.equal(resolveTpuBlastUrl("https://gw.example.com"), "https://gw.example.com/tpu/blast");
    assert.equal(resolveTpuBlastUrl("https://gw.example.com/"), "https://gw.example.com/tpu/blast");
    assert.equal(resolveTpuBlastUrl("https://gw.example.com/tpu"), "https://gw.example.com/tpu/blast");
    assert.equal(resolveTpuBlastUrl("https://gw.example.com/tpu/blast/"), "https://gw.example.com/tpu/blast");
    assert.equal(resolveTpuBlastUrl("http://127.0.0.1:14899/prefix"), "http://127.0.0.1:14899/prefix/tpu/blast");

    for (const bad of ["", "   ", "file:///etc/passwd", "ftp://127.0.0.1:14899", "javascript:alert(1)"]) {
        assert.throws(() => resolveTpuBlastUrl(bad));
    }
}

async function testDefaultPathUsesRpcUnchanged() {
    const {connection, rpcRawSends} = createMockConnection();
    const relay = await startMockRelay((_req, res) => {
        res.writeHead(200, {"content-type": "application/json"});
        res.end(JSON.stringify({ok: true, txs_blasted: 1}));
    });

    try {
        const {session: sessionId} = await uploadSession(
            connection,
            signer,
            builder,
            PROGRAM_ID,
            user,
            userState,
            BigInt(1),
            ["chunk-0", "chunk-1", "chunk-2", "chunk-3"],
            0,
            {speed: {maxRps: 0, maxConcurrency: 4, maxConcurrencyUpload: 4}},
        );
        assert.ok(new PublicKey(sessionId));
        assert.equal(rpcRawSends.length, 3, "default path must send all 3 chunks via RPC");
        assert.equal(relay.requests.length, 0, "default path must not hit TPU relay");
    } finally {
        await relay.close();
    }
}

async function testTpuRelayHappyPathZeroRpcSends() {
    const prevProfile = process.env.IQ_TX_PROFILE;
    process.env.IQ_TX_PROFILE = "v1";
    const {connection, rpcRawSends} = createMockConnection();
    const relay = await startMockRelay((req, res) => {
        const txs = Array.isArray(req.json.txs) ? req.json.txs : [];
        res.writeHead(200, {"content-type": "application/json"});
        res.end(
            JSON.stringify({
                ok: true,
                mode: "local-mock",
                txs_blasted: txs.length,
                txs_deduped: 0,
                txs_staged: txs.length,
                streams_ok: txs.length,
                streams_err: 0,
            }),
        );
    });

    try {
        const {session: sessionId} = await uploadSession(
            connection,
            signer,
            builder,
            PROGRAM_ID,
            user,
            userState,
            BigInt(2),
            ["chunk-0", "chunk-1", "chunk-2", "chunk-3"],
            0,
            {
                speed: {maxRps: 0, maxConcurrency: 4, maxConcurrencyUpload: 4},
                tpuRelayUrl: relay.baseUrl,
            },
        );
        assert.ok(new PublicKey(sessionId));
        assert.equal(rpcRawSends.length, 0, "tpuRelayUrl path must make 0 RPC sendRawTransaction calls");
        assert.equal(relay.requests.length, 1, "all 3 chunks must be sent in one POST /tpu/blast batch");

        const sent = relay.requests[0];
        assert.equal(sent.method, "POST");
        assert.equal(sent.url, "/tpu/blast");
        assert.ok(sent.contentType?.startsWith("application/json"));
        assert.ok(Array.isArray(sent.json.txs));
        assert.equal(sent.json.txs.length, 3);
        for (const b64 of sent.json.txs as string[]) {
            const raw = Buffer.from(b64, "base64");
            assert.equal(raw[0], 129, "signed txv1 wire format must start with v1 version byte 129");
        }
    } finally {
        if (prevProfile === undefined) delete process.env.IQ_TX_PROFILE;
        else process.env.IQ_TX_PROFILE = prevProfile;
        await relay.close();
    }
}

async function testFallbackOnHttp503() {
    const {connection, rpcRawSends} = createMockConnection();
    const relay = await startMockRelay((_req, res) => {
        res.writeHead(503, {"content-type": "application/json"});
        res.end(JSON.stringify({ok: false, error: "TPU relay temporarily unavailable"}));
    });

    try {
        await uploadSession(
            connection,
            signer,
            builder,
            PROGRAM_ID,
            user,
            userState,
            BigInt(3),
            ["chunk-0", "chunk-1", "chunk-2", "chunk-3"],
            0,
            {
                speed: {maxRps: 0, maxConcurrency: 4, maxConcurrencyUpload: 4},
                tpuRelayUrl: `${relay.baseUrl}/tpu/blast`,
            },
        );
        assert.equal(relay.requests.length, 1);
        assert.equal(rpcRawSends.length, 3, "HTTP 503 must fall back to RPC for all 3 chunks");
    } finally {
        await relay.close();
    }
}

async function testFallbackOnNetworkError() {
    // Grab an unused local port and close it immediately to guarantee ECONNREFUSED.
    const tmp = await startMockRelay((_req, res) => res.end());
    const closedUrl = tmp.baseUrl;
    await tmp.close();

    const {connection, rpcRawSends} = createMockConnection();
    await uploadSession(
        connection,
        signer,
        builder,
        PROGRAM_ID,
        user,
        userState,
        BigInt(4),
        ["chunk-0", "chunk-1", "chunk-2"],
        0,
        {
            speed: {maxRps: 0, maxConcurrency: 4, maxConcurrencyUpload: 4},
            tpuRelayUrl: closedUrl,
        },
    );
    assert.equal(rpcRawSends.length, 2, "network error must fall back to RPC for all chunks");
}

async function testFallbackOnPartialAndFullRejection() {
    // Case A: 200 OK with one rejected item falls back to RPC for ONLY that item.
    const partialConn = createMockConnection();
    const partialRelay = await startMockRelay((_req, res) => {
        res.writeHead(200, {"content-type": "application/json"});
        res.end(JSON.stringify({ok: true, txs_blasted: 2, rejected: [1]}));
    });
    try {
        await uploadSession(
            partialConn.connection,
            signer,
            builder,
            PROGRAM_ID,
            user,
            userState,
            BigInt(5),
            ["chunk-0", "chunk-1", "chunk-2", "chunk-3"],
            0,
            {
                speed: {maxRps: 0, maxConcurrency: 4, maxConcurrencyUpload: 4},
                tpuRelayUrl: partialRelay.baseUrl,
            },
        );
        assert.equal(partialRelay.requests.length, 1);
        assert.equal(
            partialConn.rpcRawSends.length,
            1,
            "partial rejection must fall back to RPC for only the rejected item",
        );
    } finally {
        await partialRelay.close();
    }

    // Case B: 403 Forbidden with ok:false + rejected_index falls back for the whole batch.
    const fullConn = createMockConnection();
    const fullRelay = await startMockRelay((_req, res) => {
        res.writeHead(403, {"content-type": "application/json"});
        res.end(
            JSON.stringify({
                ok: false,
                rejected_index: 0,
                reason: "NonAllowlistedProgram",
                error: "transaction 0 rejected",
            }),
        );
    });
    try {
        await uploadSession(
            fullConn.connection,
            signer,
            builder,
            PROGRAM_ID,
            user,
            userState,
            BigInt(6),
            ["chunk-0", "chunk-1", "chunk-2", "chunk-3"],
            0,
            {
                speed: {maxRps: 0, maxConcurrency: 4, maxConcurrencyUpload: 4},
                tpuRelayUrl: fullRelay.baseUrl,
            },
        );
        assert.equal(fullRelay.requests.length, 1);
        assert.equal(
            fullConn.rpcRawSends.length,
            3,
            "403 batch rejection must fall back to RPC for the entire batch",
        );
    } finally {
        await fullRelay.close();
    }
}

async function testBatchSplittingTimeoutAndAbortSignal() {
    // 1. Batch > MAX_TPU_BLAST_BATCH (512) splits into 512 + 3.
    const splitRelay = await startMockRelay((req, res) => {
        const txs = Array.isArray(req.json.txs) ? req.json.txs : [];
        res.writeHead(200, {"content-type": "application/json"});
        res.end(JSON.stringify({ok: true, txs_blasted: txs.length, txs_deduped: 0}));
    });
    try {
        const rawTxs = Array.from({length: MAX_TPU_BLAST_BATCH + 3}, (_, i) =>
            Buffer.from([i & 0xff, (i >> 8) & 0xff, 1, 2]),
        );
        const result = await blastTpuRelayBatch(resolveTpuBlastUrl(splitRelay.baseUrl), rawTxs);
        assert.deepEqual(result.fallbackIndices, []);
        assert.equal(splitRelay.requests.length, 2);
        assert.equal((splitRelay.requests[0].json.txs as string[]).length, MAX_TPU_BLAST_BATCH);
        assert.equal((splitRelay.requests[1].json.txs as string[]).length, 3);
    } finally {
        await splitRelay.close();
    }

    // 2. Relay timeout triggers fallback indices rather than throwing.
    let pendingRes: http.ServerResponse | undefined;
    const slowRelay = await startMockRelay((_req, res) => {
        pendingRes = res;
    });
    try {
        const res = await blastTpuRelayBatch(
            resolveTpuBlastUrl(slowRelay.baseUrl),
            [Buffer.from([1, 2, 3]), Buffer.from([4, 5, 6])],
            {timeoutMs: 50},
        );
        assert.deepEqual(res.fallbackIndices, [0, 1]);
        assert.ok(res.lastError instanceof Error);
    } finally {
        pendingRes?.destroy();
        await slowRelay.close();
    }

    // 3. Caller AbortSignal propagates AbortError without falling back.
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        () =>
            blastTpuRelayBatch("http://127.0.0.1:1/tpu/blast", [Buffer.from([1, 2, 3])], {
                signal: controller.signal,
            }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
}

async function main() {
    testUrlNormalization();
    // Run sequentially because this test toggles process.env.IQ_TX_PROFILE = "v1".
    await testTpuRelayHappyPathZeroRpcSends();
    await Promise.all([
        testDefaultPathUsesRpcUnchanged(),
        testFallbackOnHttp503(),
        testFallbackOnNetworkError(),
        testFallbackOnPartialAndFullRejection(),
        testBatchSplittingTimeoutAndAbortSignal(),
    ]);
    console.log("tpu relay blast: 7 test groups passed (default RPC, 0-RPC blast, 503/network/rejection fallback, 512-tx splitting, timeout & AbortSignal)");
}

main().catch((err) => {
    console.error("tpu relay blast tests failed", err);
    process.exitCode = 1;
});
