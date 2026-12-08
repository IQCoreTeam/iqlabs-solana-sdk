import assert from "node:assert/strict";
import {test} from "node:test";
import {Connection, Keypair, PublicKey} from "@solana/web3.js";
import {createInstructionBuilder, PROGRAM_ID} from "../../src/contract";
import {uploadSession} from "../../src/sdk/writer/uploading_methods";

const blockhash = PublicKey.default.toBase58();

test("uploadSession uses escalating Alpenglow-friendly chunk status poll intervals", async () => {
    const signer = Keypair.generate();
    const builder = createInstructionBuilder(require("../../idl/code_in.json"), PROGRAM_ID);
    const connection = new Connection("http://127.0.0.1:1");
    let statusCalls = 0;

    connection.getAccountInfo = async () => null;
    connection.getLatestBlockhash = async () => ({blockhash, lastValidBlockHeight: 100});
    connection.getBlockHeight = async () => 50;
    connection.sendRawTransaction = async () => "tx-sig";
    connection.confirmTransaction = async () => ({context: {slot: 1}, value: {err: null}});
    connection.getSignatureStatuses = async (sigs) => {
        statusCalls += 1;
        // Let the first 4 polls miss so the full escalation curve runs, then land on poll 5.
        const landed = statusCalls >= 5;
        return {
            context: {slot: 1},
            value: sigs.map(() => (landed ? {slot: 1, confirmations: 1, confirmationStatus: "confirmed", err: null} : null)),
        };
    };

    const delays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
        // Leave sendReporting's 3000ms progress timer pending so Promise.race resolves via blast().
        if (ms === 3000) return 0 as any;
        if (typeof ms === "number" && ms > 0) delays.push(ms);
        fn(...args);
        return 0 as any;
    }) as typeof setTimeout;

    try {
        await uploadSession(
            connection,
            signer,
            builder,
            PROGRAM_ID,
            signer.publicKey,
            PublicKey.default,
            0n,
            ["chunk-0", "chunk-1"],
            0,
            {speed: {maxRps: 0, maxConcurrency: 1, maxConcurrencyUpload: 1}},
        );
    } finally {
        globalThis.setTimeout = origSetTimeout;
    }

    assert.deepEqual(delays, [250, 400, 600, 800, 800]);
});
