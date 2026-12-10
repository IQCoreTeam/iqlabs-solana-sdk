import assert from "node:assert/strict";
import {ed25519} from "@noble/curves/ed25519.js";
import {Connection, Keypair, PublicKey, SystemProgram} from "@solana/web3.js";
import {createInstructionBuilder, postChunkInstruction, PROGRAM_ID} from "../../src/contract";
import {FEATURE_PROGRAM_ID, TX_V1_FEATURE_GATE} from "../../src/sdk/constants";
import {POST_CHUNK_COMPUTE_UNIT_LIMIT, uploadSession} from "../../src/sdk/writer/uploading_methods";
import {buildV1Transaction, sendTxV1} from "../../src/sdk/writer/v1_tx";

const V1_VERSION_BYTE = 129;
const EXPECTED_CONFIG_MASK = (1 << 2) | (1 << 3);
const DEFAULT_COMPUTE_UNIT_LIMIT = 200_000;
const EXPECTED_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 32 * 1024 * 1024;

function parseV1ConfigBudget(raw: Buffer, signerPubkey: PublicKey) {
    assert.equal(raw[0], V1_VERSION_BYTE, "expected SIMD-0296 v1 version byte");
    const configMask = raw.readUInt32LE(4);
    assert.equal(configMask, EXPECTED_CONFIG_MASK, "expected SIMD-0385 CU + loaded accounts config mask");

    const numInstructions = raw[40];
    const numAccountKeys = raw[41];
    const configValuesOffset = 42 + numAccountKeys * 32;
    const computeUnitLimit = raw.readUInt32LE(configValuesOffset);
    const loadedAccountsDataSizeLimit = raw.readUInt32LE(configValuesOffset + 4);

    const message = raw.subarray(0, raw.length - 64);
    const signature = raw.subarray(raw.length - 64);
    assert.equal(
        ed25519.verify(signature, message, signerPubkey.toBytes()),
        true,
        "expected valid ed25519 signature over v1 message",
    );

    return {
        numInstructions,
        numAccountKeys,
        computeUnitLimit,
        loadedAccountsDataSizeLimit,
    };
}

async function testBuildV1TransactionComputeUnitLimit() {
    const signer = Keypair.fromSeed(new Uint8Array(32).fill(7));
    const session = Keypair.fromSeed(new Uint8Array(32).fill(8)).publicKey;
    const blockhash = PublicKey.default.toBase58();
    const builder = createInstructionBuilder(require("../../idl/code_in.json"), PROGRAM_ID);
    const postChunkIx = postChunkInstruction(
        builder,
        {user: signer.publicKey, session},
        {index: 1, chunk: "hello-v1-chunk", method: 0, decode_break: 0},
    );

    const defaultTx = buildV1Transaction(signer, [postChunkIx], blockhash);
    const defaultParsed = parseV1ConfigBudget(defaultTx.raw, signer.publicKey);
    assert.equal(defaultParsed.computeUnitLimit, DEFAULT_COMPUTE_UNIT_LIMIT);
    assert.equal(defaultParsed.loadedAccountsDataSizeLimit, EXPECTED_LOADED_ACCOUNTS_DATA_SIZE_LIMIT);

    const postChunkTx = buildV1Transaction(signer, [postChunkIx], blockhash, POST_CHUNK_COMPUTE_UNIT_LIMIT);
    const postChunkParsed = parseV1ConfigBudget(postChunkTx.raw, signer.publicKey);
    assert.equal(POST_CHUNK_COMPUTE_UNIT_LIMIT, 15_000);
    assert.equal(postChunkParsed.computeUnitLimit, 15_000);
    assert.equal(postChunkParsed.loadedAccountsDataSizeLimit, EXPECTED_LOADED_ACCOUNTS_DATA_SIZE_LIMIT);
}

async function testSendTxV1ForwardsComputeUnitLimit() {
    const signer = Keypair.fromSeed(new Uint8Array(32).fill(9));
    const blockhash = PublicKey.default.toBase58();
    const sentRaw: Buffer[] = [];
    const fakeConnection = {
        getLatestBlockhash: async () => ({blockhash, lastValidBlockHeight: 100}),
        sendRawTransaction: async (raw: Buffer) => {
            sentRaw.push(Buffer.from(raw));
            return `sig-${sentRaw.length}`;
        },
        confirmTransaction: async () => ({value: {err: null}}),
    } as unknown as Connection;

    const ix = SystemProgram.transfer({
        fromPubkey: signer.publicKey,
        toPubkey: signer.publicKey,
        lamports: 1,
    });

    await sendTxV1(fakeConnection, signer, [ix], true);
    await sendTxV1(fakeConnection, signer, [ix], true, POST_CHUNK_COMPUTE_UNIT_LIMIT);

    assert.equal(sentRaw.length, 2);
    assert.equal(parseV1ConfigBudget(sentRaw[0], signer.publicKey).computeUnitLimit, DEFAULT_COMPUTE_UNIT_LIMIT);
    assert.equal(parseV1ConfigBudget(sentRaw[1], signer.publicKey).computeUnitLimit, POST_CHUNK_COMPUTE_UNIT_LIMIT);
}

async function testUploadSessionUses15kOnlyForPostChunk() {
    const signer = Keypair.fromSeed(new Uint8Array(32).fill(11));
    const userState = Keypair.fromSeed(new Uint8Array(32).fill(12)).publicKey;
    const blockhash = PublicKey.default.toBase58();
    const builder = createInstructionBuilder(require("../../idl/code_in.json"), PROGRAM_ID);
    const sentRaw: Buffer[] = [];
    const fakeConnection = {
        rpcEndpoint: "https://unit-test-v1-cu-limit.local",
        getAccountInfo: async (pubkey: PublicKey) => {
            if (pubkey.toBase58() === TX_V1_FEATURE_GATE) {
                return {
                    owner: new PublicKey(FEATURE_PROGRAM_ID),
                    data: Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 0]),
                };
            }
            return null;
        },
        getLatestBlockhash: async () => ({blockhash, lastValidBlockHeight: 100}),
        sendRawTransaction: async (raw: Buffer) => {
            sentRaw.push(Buffer.from(raw));
            return `sig-${sentRaw.length}`;
        },
        confirmTransaction: async () => ({value: {err: null}}),
        getSignatureStatuses: async (sigs: string[]) => ({
            value: sigs.map(() => ({err: null, confirmationStatus: "confirmed"})),
        }),
        getBlockHeight: async () => 1,
    } as unknown as Connection;

    await uploadSession(
        fakeConnection,
        signer,
        builder,
        PROGRAM_ID,
        signer.publicKey,
        userState,
        1n,
        ["chunk-0", "chunk-1", "chunk-2"],
        0,
        {speed: "fast"},
    );

    // Tx 0: create_session + first post_chunk keeps default 200,000 CU.
    // Tx 1 & 2: post_chunk batch txs use 15,000 CU.
    assert.equal(sentRaw.length, 3);
    const createParsed = parseV1ConfigBudget(sentRaw[0], signer.publicKey);
    assert.equal(createParsed.numInstructions, 2);
    assert.equal(createParsed.computeUnitLimit, DEFAULT_COMPUTE_UNIT_LIMIT);

    for (const chunkRaw of sentRaw.slice(1)) {
        const parsed = parseV1ConfigBudget(chunkRaw, signer.publicKey);
        assert.equal(parsed.numInstructions, 1);
        assert.equal(parsed.computeUnitLimit, POST_CHUNK_COMPUTE_UNIT_LIMIT);
    }
}

async function main() {
    await testBuildV1TransactionComputeUnitLimit();
    await testSendTxV1ForwardsComputeUnitLimit();
    await testUploadSessionUses15kOnlyForPostChunk();
    console.log("v1 tx compute unit limit tests passed (default 200,000 CU, post_chunk 15,000 CU)");
}

main().catch((error) => {
    console.error("v1 tx compute unit limit tests failed", error);
    process.exitCode = 1;
});
