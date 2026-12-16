import assert from "node:assert/strict";
import test from "node:test";
import {BN, BorshAccountsCoder, BorshInstructionCoder, type Idl} from "@coral-xyz/anchor";
import {type Connection, Keypair, PublicKey, type VersionedTransactionResponse} from "@solana/web3.js";

import {DEFAULT_ANCHOR_PROGRAM_ID, getUserPda} from "../../src/contract";
import {
    collectSignatures,
    fetchInventoryTransactions,
    getSessionPdaList,
    readCodeIn,
    readConnection,
    readInventoryMetadata,
    readTableRows,
    readUserState,
} from "../../src/sdk/reader";
import {decideReadMode} from "../../src/sdk/reader/reader_profile";
import {setRpcUrl} from "../../src/sdk/utils/connection_helper";

const IDL = require("../../idl/code_in.json") as Idl;
const IX_CODER = new BorshInstructionCoder(IDL);
const ACCOUNT_CODER = new BorshAccountsCoder(IDL);
const PROGRAM_ID = new PublicKey(DEFAULT_ANCHOR_PROGRAM_ID);

const makeTx = (
    signer: PublicKey,
    instructions: Array<{name: string; data: Record<string, unknown>}>,
    blockTime = Math.floor(Date.now() / 1000) - 60,
): VersionedTransactionResponse => {
    const keys = [signer, PROGRAM_ID];
    return {
        blockTime,
        meta: {err: null},
        transaction: {
            message: {
                header: {numRequiredSignatures: 1},
                staticAccountKeys: keys,
                getAccountKeys: () => ({get: (index: number) => keys[index]}),
                compiledInstructions: instructions.map(({name, data}) => ({
                    programIdIndex: 1,
                    accountKeyIndexes: [0],
                    data: IX_CODER.encode(name, data),
                })),
            },
        },
    } as unknown as VersionedTransactionResponse;
};

const makeSessionAccount = (totalChunks: number): Buffer => {
    const data = Buffer.alloc(14);
    data.writeUInt32LE(totalChunks, 9);
    data[13] = 1;
    return data;
};

const SIG_LEN = 88;
const makeSig = (prefix: string) => prefix.padEnd(SIG_LEN, "1");

test("concurrent reads with explicit Connections stay isolated across chains", async () => {
    // Point global RPC at a Helius-shaped dead URL to ensure neither default
    // getConnection() nor GTFA leaks out of caller-provided Connections.
    setRpcUrl("https://mainnet.helius-rpc.com/?api-key=must-not-be-used");

    const writerA = Keypair.generate().publicKey;
    const writerB = Keypair.generate().publicKey;
    const sessionA = Keypair.generate().publicKey;
    const sessionB = Keypair.generate().publicKey;

    const headSigA = makeSig("HeadA");
    const chunkSigA = makeSig("ChunkA");
    const headSigB = makeSig("HeadB");
    const tailSigB = makeSig("TailB");
    const prevSigB = makeSig("PrevB");

    const callsA: string[] = [];
    const callsB: string[] = [];

    const connA = {
        rpcEndpoint: "https://chain-a.example",
        async getTransaction(sig: string) {
            callsA.push(`getTransaction:${sig}`);
            await new Promise((r) => setTimeout(r, 10));
            if (sig === headSigA) {
                return makeTx(writerA, [{
                    name: "user_inventory_code_in",
                    data: {
                        on_chain_path: sessionA.toBase58(),
                        metadata: JSON.stringify({chain: "solana"}),
                        session: null,
                    },
                }]);
            }
            if (sig === chunkSigA) {
                return makeTx(writerA, [{
                    name: "post_chunk",
                    data: {index: 0, chunk: "hello from chain A", method: 0, decode_break: 0},
                }]);
            }
            return null;
        },
        async getAccountInfo(pubkey: PublicKey) {
            callsA.push(`getAccountInfo:${pubkey.toBase58()}`);
            if (pubkey.equals(sessionA)) {
                return {data: makeSessionAccount(1)};
            }
            return null;
        },
        async getSignaturesForAddress(pubkey: PublicKey) {
            callsA.push(`getSignaturesForAddress:${pubkey.toBase58()}`);
            if (pubkey.equals(sessionA)) {
                return [{signature: chunkSigA}];
            }
            return [{signature: headSigA}];
        },
    } as unknown as Connection;

    const connB = {
        rpcEndpoint: "https://chain-b.example",
        async getTransaction(sig: string) {
            callsB.push(`getTransaction:${sig}`);
            await new Promise((r) => setTimeout(r, 5));
            if (sig === headSigB) {
                return makeTx(writerB, [{
                    name: "user_inventory_code_in",
                    data: {
                        on_chain_path: tailSigB,
                        metadata: JSON.stringify({chain: "soon", total_chunks: 2}),
                        session: null,
                    },
                }]);
            }
            if (sig === tailSigB) {
                return makeTx(writerB, [{
                    name: "send_code",
                    data: {code: " chain B", before_tx: prevSigB, method: 0, decode_break: 0},
                }]);
            }
            if (sig === prevSigB) {
                return makeTx(writerB, [{
                    name: "send_code",
                    data: {code: "hello from", before_tx: "Genesis", method: 0, decode_break: 0},
                }]);
            }
            return null;
        },
        async getAccountInfo(pubkey: PublicKey) {
            callsB.push(`getAccountInfo:${pubkey.toBase58()}`);
            return null;
        },
        async getSignaturesForAddress(pubkey: PublicKey) {
            callsB.push(`getSignaturesForAddress:${pubkey.toBase58()}`);
            return [{signature: headSigB}];
        },
    } as unknown as Connection;

    const [resA, resB] = await Promise.all([
        readCodeIn(headSigA, undefined, undefined, connA),
        readCodeIn(headSigB, undefined, undefined, connB),
    ]);

    assert.equal(resA.data, "hello from chain A");
    assert.deepEqual(JSON.parse(resA.metadata), {chain: "solana"});
    assert.equal(resB.data, "hello from chain B");
    assert.deepEqual(JSON.parse(resB.metadata), {chain: "soon", total_chunks: 2});

    assert.ok(callsA.includes(`getTransaction:${headSigA}`));
    assert.ok(callsA.includes(`getAccountInfo:${sessionA.toBase58()}`));
    assert.ok(callsA.includes(`getSignaturesForAddress:${sessionA.toBase58()}`));
    assert.ok(callsA.includes(`getTransaction:${chunkSigA}`));
    assert.ok(!callsA.some((c) => c.includes(headSigB) || c.includes(tailSigB)));

    assert.ok(callsB.includes(`getTransaction:${headSigB}`));
    assert.ok(callsB.includes(`getTransaction:${tailSigB}`));
    assert.ok(callsB.includes(`getTransaction:${prevSigB}`));
    assert.ok(!callsB.some((c) => c.includes(headSigA) || c.includes(sessionA.toBase58())));
});

test("secondary reader helpers respect explicit Connection", async () => {
    setRpcUrl("https://global.invalid");

    const owner = Keypair.generate().publicKey;
    const partyA = Keypair.generate().publicKey;
    const partyB = Keypair.generate().publicKey;
    const tableAccount = Keypair.generate().publicKey;
    const rowSig = makeSig("RowTx");
    const profileSig = makeSig("ProfTx");

    const userPda = getUserPda(owner, PROGRAM_ID);
    const userStateBuf = await ACCOUNT_CODER.encode("UserState", {
        owner,
        trail_anchor: Buffer.alloc(0),
        metadata: Buffer.from(profileSig, "utf8"),
        total_session_files: new BN(2),
    });

    const rowTx = makeTx(owner, [{
        name: "user_inventory_code_in",
        data: {
            on_chain_path: "",
            metadata: JSON.stringify({data: JSON.stringify({title: "ok"})}),
            session: null,
        },
    }]);
    const profileTx = makeTx(owner, [{
        name: "user_inventory_code_in",
        data: {
            on_chain_path: "",
            metadata: JSON.stringify({data: "bio-text"}),
            session: null,
        },
    }]);

    let accountCalls = 0;
    const conn = {
        rpcEndpoint: "https://custom.example",
        async getSignaturesForAddress() {
            return [{signature: rowSig}];
        },
        async getTransaction(sig: string) {
            if (sig === rowSig) return rowTx;
            if (sig === profileSig) return profileTx;
            return null;
        },
        async getAccountInfo(pubkey: PublicKey) {
            accountCalls += 1;
            if (pubkey.equals(userPda)) {
                return {data: userStateBuf};
            }
            return null;
        },
    } as unknown as Connection;

    const sigs = await collectSignatures(tableAccount, 10, conn);
    assert.deepEqual(sigs, [rowSig]);

    const rows = await readTableRows(tableAccount, {limit: 5}, conn);
    assert.deepEqual(rows, [{title: "ok", __txSignature: rowSig}]);

    const meta = await readInventoryMetadata(rowSig, conn);
    assert.equal(meta.onChainPath, "");

    const inv = await fetchInventoryTransactions(owner, 5, undefined, conn);
    assert.equal(inv.length, 1);
    assert.equal(inv[0].signature, rowSig);

    const mode = await decideReadMode(rowSig, conn);
    assert.equal(mode.freshness, "fresh");

    const userState = await readUserState(owner.toBase58(), conn);
    assert.equal(userState.owner, owner.toBase58());
    assert.equal(userState.profileData, "bio-text");
    assert.equal(userState.totalSessionFiles, 2n);

    const sessions = await getSessionPdaList(owner.toBase58(), conn);
    assert.equal(sessions.length, 2);

    await assert.rejects(() => readConnection("root", partyA.toBase58(), partyB.toBase58(), conn), /connection table not found/);
    assert.ok(accountCalls >= 3);
});
