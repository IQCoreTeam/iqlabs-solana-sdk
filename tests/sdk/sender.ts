import assert from "node:assert/strict";
import test from "node:test";
import {type Connection, Keypair, PublicKey, type SendOptions, SystemProgram, TransactionInstruction} from "@solana/web3.js";
import type {Idl} from "@coral-xyz/anchor";

import iqlabs, {getSenderUrl as rootGetSenderUrl, setSenderUrl as rootSetSenderUrl} from "../../src/index";
import {createInstructionBuilder, PROGRAM_ID} from "../../src/contract";
import {detectConnectionSettings, getSenderUrl, setSenderUrl} from "../../src/sdk/utils/connection_helper";
import {sendRawTransactionWithSender} from "../../src/sdk/utils/sender";
import {uploadSession} from "../../src/sdk/writer/uploading_methods";
import {sendTxV1} from "../../src/sdk/writer/v1_tx";
import {sendTx} from "../../src/sdk/writer/writer_utils";

const IDL = require("../../idl/code_in.json") as Idl;
const SENDER_URL = "https://your-sender.example/tpu/rpc";
const ENV_KEYS = ["IQLABS_SENDER_URL", "NEXT_PUBLIC_IQLABS_SENDER_URL", "IQ_TX_PROFILE"] as const;

async function withCleanEnv(fn: () => Promise<void>) {
    const originalFetch = globalThis.fetch;
    const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    setSenderUrl(null);
    try {
        await fn();
    } finally {
        setSenderUrl(null);
        globalThis.fetch = originalFetch;
        for (const k of ENV_KEYS) {
            const v = saved.get(k);
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

function makeMockConnection(impl?: (raw: Buffer | Uint8Array | Array<number>, options?: SendOptions) => Promise<string>) {
    const rpcCalls: Array<{raw: Buffer | Uint8Array | Array<number>; options?: SendOptions}> = [];
    const connection = {
        rpcEndpoint: "https://rpc.example",
        async sendRawTransaction(raw: Buffer | Uint8Array | Array<number>, options?: SendOptions) {
            rpcCalls.push({raw, options});
            return impl ? impl(raw, options) : "rpc-fallback-sig";
        },
        async getLatestBlockhash() {
            return {blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 100};
        },
        async confirmTransaction() {
            return {context: {slot: 1}, value: {err: null}};
        },
        async getSignatureStatuses(sigs: string[]) {
            return {context: {slot: 1}, value: sigs.map(() => ({err: null, confirmationStatus: "confirmed"}))};
        },
        async getBlockHeight() {
            return 1;
        },
    } as unknown as Connection;
    return {connection, rpcCalls};
}

test("unset sender URL sends directly via connection.sendRawTransaction with zero fetch calls", async () => {
    await withCleanEnv(async () => {
        let fetchCalls = 0;
        globalThis.fetch = (async () => {
            fetchCalls += 1;
            throw new Error("fetch must not be called");
        }) as typeof fetch;

        const {connection, rpcCalls} = makeMockConnection();
        const raw = Buffer.from([1, 2, 3, 4]);
        const opts: SendOptions = {skipPreflight: true, maxRetries: 2};
        assert.equal(await sendRawTransactionWithSender(connection, raw, opts), "rpc-fallback-sig");
        assert.equal(fetchCalls, 0);
        assert.equal(rpcCalls.length, 1);
        assert.equal(rpcCalls[0].raw, raw);
        assert.deepEqual(rpcCalls[0].options, opts);
    });
});

test("IQLABS_SENDER_URL posts JSON-RPC 2.0 sendTransaction with base64 tx and forwarded SendOptions", async () => {
    await withCleanEnv(async () => {
        process.env.IQLABS_SENDER_URL = SENDER_URL;
        const requests: Array<{url: string; method?: string; body: any}> = [];
        globalThis.fetch = (async (url: any, init: any) => {
            requests.push({url: String(url), method: init?.method, body: JSON.parse(String(init?.body ?? "{}"))});
            return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "sender-sig-1", error: null}), {status: 200});
        }) as typeof fetch;

        const {connection, rpcCalls} = makeMockConnection();
        const slice = new Uint8Array([9, 9, 10, 20, 30, 9]).subarray(2, 5);
        const options: SendOptions = {skipPreflight: true, preflightCommitment: "processed", maxRetries: 0, minContextSlot: 42};
        assert.equal(await sendRawTransactionWithSender(connection, slice, options), "sender-sig-1");
        assert.equal(rpcCalls.length, 0);
        assert.equal(requests[0].url, SENDER_URL);
        assert.equal(requests[0].method, "POST");
        assert.deepEqual(requests[0].body, {
            jsonrpc: "2.0",
            id: 1,
            method: "sendTransaction",
            params: [Buffer.from([10, 20, 30]).toString("base64"), {encoding: "base64", ...options}],
        });

        await sendRawTransactionWithSender(connection, [65, 66, 67]);
        assert.deepEqual(requests[1].body.params, [Buffer.from([65, 66, 67]).toString("base64"), {encoding: "base64"}]);
    });
});

test("getSenderUrl resolves IQLABS_SENDER_URL, NEXT_PUBLIC fallback, and rejects non-http(s) or blank values", async () => {
    await withCleanEnv(async () => {
        assert.equal(getSenderUrl(), undefined);
        assert.equal(detectConnectionSettings().senderUrl, undefined);

        process.env.NEXT_PUBLIC_IQLABS_SENDER_URL = "https://public-sender.example/rpc";
        assert.equal(getSenderUrl(), "https://public-sender.example/rpc");
        assert.equal(detectConnectionSettings().senderUrl, "https://public-sender.example/rpc");

        process.env.IQLABS_SENDER_URL = "   ";
        assert.equal(getSenderUrl(), "https://public-sender.example/rpc");

        process.env.IQLABS_SENDER_URL = "http://localhost:8899/rpc";
        assert.equal(getSenderUrl(), "http://localhost:8899/rpc");

        process.env.IQLABS_SENDER_URL = "ws://invalid.example";
        assert.equal(getSenderUrl(), "https://public-sender.example/rpc");

        delete process.env.NEXT_PUBLIC_IQLABS_SENDER_URL;
        assert.equal(getSenderUrl(), undefined);

        process.env.IQLABS_SENDER_URL = "not-a-url";
        assert.equal(getSenderUrl(), undefined);
    });
});

test("setSenderUrl overrides env, validates http(s), clears on null/blank, and is exported from root index", async () => {
    assert.equal(rootSetSenderUrl, setSenderUrl);
    assert.equal(rootGetSenderUrl, getSenderUrl);
    assert.equal(iqlabs.setSenderUrl, setSenderUrl);
    assert.equal(iqlabs.getSenderUrl, getSenderUrl);
    assert.equal(iqlabs.utils.setSenderUrl, setSenderUrl);
    assert.equal(iqlabs.utils.getSenderUrl, getSenderUrl);

    await withCleanEnv(async () => {
        process.env.IQLABS_SENDER_URL = "https://env-sender.example/rpc";
        assert.equal(getSenderUrl(), "https://env-sender.example/rpc");

        setSenderUrl(`  ${SENDER_URL}  `);
        assert.equal(getSenderUrl(), SENDER_URL);
        assert.equal(detectConnectionSettings().senderUrl, SENDER_URL);

        assert.throws(() => setSenderUrl("ws://invalid.example"), /setSenderUrl requires a valid http\(s\) url/);
        assert.throws(() => setSenderUrl("not-a-url"), /setSenderUrl requires a valid http\(s\) url/);
        assert.throws(() => setSenderUrl("javascript:alert(1)"), /setSenderUrl requires a valid http\(s\) url/);
        assert.equal(getSenderUrl(), SENDER_URL);

        const urls: string[] = [];
        globalThis.fetch = (async (url: any) => {
            urls.push(String(url));
            return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "runtime-sender-sig"}));
        }) as typeof fetch;
        const {connection, rpcCalls} = makeMockConnection();
        assert.equal(await sendRawTransactionWithSender(connection, Buffer.from([1, 2, 3])), "runtime-sender-sig");
        assert.deepEqual(urls, [SENDER_URL]);
        assert.equal(rpcCalls.length, 0);

        setSenderUrl(null);
        assert.equal(getSenderUrl(), "https://env-sender.example/rpc");

        delete process.env.IQLABS_SENDER_URL;
        assert.equal(getSenderUrl(), undefined);

        setSenderUrl("http://localhost:8899/rpc");
        assert.equal(getSenderUrl(), "http://localhost:8899/rpc");
        setSenderUrl("   ");
        assert.equal(getSenderUrl(), undefined);

        setSenderUrl("http://localhost:8899/rpc");
        setSenderUrl(undefined);
        assert.equal(getSenderUrl(), undefined);
    });
});

test("sender falls back to connection.sendRawTransaction on HTTP, JSON-RPC, parse, network, and timeout failures", async (t) => {
    const cases: Array<{name: string; handler: typeof fetch}> = [
        {name: "HTTP 503", handler: async () => new Response("unavailable", {status: 503})},
        {name: "HTTP 429", handler: async () => new Response("rate limited", {status: 429})},
        {name: "HTTP 500", handler: async () => new Response("server error", {status: 500})},
        {name: "HTTP 400", handler: async () => new Response("bad request", {status: 400})},
        {name: "JSON-RPC -32601", handler: async () => new Response(JSON.stringify({jsonrpc: "2.0", id: 1, error: {code: -32601, message: "not found"}}))},
        {name: "JSON-RPC -32002", handler: async () => new Response(JSON.stringify({jsonrpc: "2.0", id: 1, error: {code: -32002, message: "preflight"}}))},
        {name: "invalid JSON", handler: async () => new Response("{not-json", {status: 200})},
        {name: "missing result", handler: async () => new Response(JSON.stringify({jsonrpc: "2.0", id: 1}))},
        {name: "empty result", handler: async () => new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: ""}))},
        {name: "non-string result", handler: async () => new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: 12345}))},
        {name: "network error", handler: async () => { throw new TypeError("fetch failed"); }},
    ];

    for (const tc of cases) {
        await withCleanEnv(async () => {
            process.env.IQLABS_SENDER_URL = SENDER_URL;
            globalThis.fetch = tc.handler;
            const {connection, rpcCalls} = makeMockConnection();
            assert.equal(await sendRawTransactionWithSender(connection, Buffer.from([7, 8, 9]), {skipPreflight: true}), "rpc-fallback-sig", tc.name);
            assert.equal(rpcCalls.length, 1, tc.name);
            assert.deepEqual(rpcCalls[0].options, {skipPreflight: true});
        });
    }

    await withCleanEnv(async () => {
        process.env.IQLABS_SENDER_URL = SENDER_URL;
        t.mock.timers.enable({apis: ["setTimeout"]});
        try {
            globalThis.fetch = ((_url, init) => new Promise((_res, rej) => {
                if (init?.signal?.aborted) return rej(new Error("aborted"));
                init?.signal?.addEventListener("abort", () => rej(new Error("aborted")), {once: true});
            })) as typeof fetch;

            const {connection, rpcCalls} = makeMockConnection();
            const pending = sendRawTransactionWithSender(connection, Buffer.from([7, 8, 9]), {skipPreflight: true});
            t.mock.timers.tick(10_000);
            assert.equal(await pending, "rpc-fallback-sig");
            assert.equal(rpcCalls.length, 1);
        } finally {
            t.mock.timers.reset();
        }
    });

    await withCleanEnv(async () => {
        process.env.IQLABS_SENDER_URL = SENDER_URL;
        globalThis.fetch = (async () => new Response("down", {status: 503})) as typeof fetch;
        const {connection, rpcCalls} = makeMockConnection(async () => { throw new Error("rpc-also-failed"); });
        await assert.rejects(() => sendRawTransactionWithSender(connection, Buffer.from([1, 2, 3])), /rpc-also-failed/);
        assert.equal(rpcCalls.length, 1);
    });
});

test("wired writer paths (sendTx, sendTxV1, uploadSession) route through IQLABS_SENDER_URL and fall back on failure", async () => {
    const signer = Keypair.fromSeed(new Uint8Array(32).fill(42));
    const noopIx = new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [{pubkey: signer.publicKey, isSigner: true, isWritable: true}],
        data: Buffer.from([1, 2, 3]),
    });

    await withCleanEnv(async () => {
        process.env.IQ_TX_PROFILE = "legacy";
        process.env.IQLABS_SENDER_URL = SENDER_URL;
        let senderCalls = 0;
        globalThis.fetch = (async () => {
            senderCalls += 1;
            return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `sender-tx-${senderCalls}`}));
        }) as typeof fetch;

        const {connection, rpcCalls} = makeMockConnection();
        assert.equal(await sendTx(connection, signer, noopIx, true), "sender-tx-1");
        assert.equal(await sendTxV1(connection, signer, [noopIx], true), "sender-tx-2");
        assert.equal(senderCalls, 2);
        assert.equal(rpcCalls.length, 0);

        globalThis.fetch = (async () => new Response("down", {status: 503})) as typeof fetch;
        assert.equal(await sendTx(connection, signer, noopIx, true), "rpc-fallback-sig");
        assert.equal(await sendTxV1(connection, signer, [noopIx], true), "rpc-fallback-sig");
        assert.equal(rpcCalls.length, 2);
    });

    await withCleanEnv(async () => {
        process.env.IQ_TX_PROFILE = "legacy";
        process.env.IQLABS_SENDER_URL = SENDER_URL;
        const builder = createInstructionBuilder(IDL, PROGRAM_ID);
        const userState = Keypair.fromSeed(new Uint8Array(32).fill(43)).publicKey;

        const senderPayloads: any[] = [];
        globalThis.fetch = (async (_url: any, init: any) => {
            senderPayloads.push(JSON.parse(String(init?.body ?? "{}")));
            return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `session-sender-${senderPayloads.length}`}));
        }) as typeof fetch;

        const okMock = makeMockConnection();
        await uploadSession(okMock.connection, signer, builder, PROGRAM_ID, signer.publicKey, userState, BigInt(0), ["c0", "c1"], 0, {speed: "extreme"});
        assert.equal(senderPayloads.length, 2);
        assert.equal(senderPayloads[1].method, "sendTransaction");
        assert.deepEqual(senderPayloads[1].params[1], {encoding: "base64", skipPreflight: true});
        assert.equal(okMock.rpcCalls.length, 0);

        globalThis.fetch = (async () => new Response("overloaded", {status: 503})) as typeof fetch;
        const fbMock = makeMockConnection();
        await uploadSession(fbMock.connection, signer, builder, PROGRAM_ID, signer.publicKey, userState, BigInt(0), ["c0", "c1"], 0, {speed: "extreme"});
        assert.equal(fbMock.rpcCalls.length, 2);
        assert.deepEqual(fbMock.rpcCalls[1].options, {skipPreflight: true});
    });
});
