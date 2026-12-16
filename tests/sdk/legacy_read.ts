import assert from "node:assert/strict";
import test from "node:test";
import {PublicKey, type VersionedTransactionResponse} from "@solana/web3.js";

import {LEGACY_CODE_IN_PROGRAM_IDS} from "../../src/contract";
import {decodeUserInventoryCodeIn} from "../../src/sdk/reader/reader_utils";

const borshString = (value: string) => {
    const bytes = Buffer.from(value, "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    return Buffer.concat([length, bytes]);
};

// A legacy db_code_in: its discriminator, then (handle, tail_tx, type_field, offset).
const TAIL = "2U8RhGmSMc2gMNpj4kEhvr9rAKnQ79sy4p3SBsDH5fcMGMNCiSLw7eH3pKXvxuZcit8G8AKpi8yQuapjHVL8MBd3";
const legacyHead = (discriminator: number[]) => Buffer.concat([
    Buffer.from(discriminator),
    borshString("IQ6900"),
    borshString(TAIL),
    borshString("base64"),
    borshString("146TEhpBUFMEqUPMjj3J"),
]);

const txWith = (program: string, data: Buffer) => {
    const keys = [PublicKey.default, new PublicKey(program)];
    return {
        transaction: {
            message: {
                getAccountKeys: () => ({get: (index: number) => keys[index]}),
                compiledInstructions: [{programIdIndex: 1, accountKeyIndexes: [0], data}],
            },
        },
    } as unknown as VersionedTransactionResponse;
};

const DB_CODE_IN = [38, 100, 165, 242, 99, 137, 206, 108];
const DB_CODE_IN_FOR_FREE = [222, 10, 161, 143, 232, 225, 215, 19];

test("a legacy head reads as today's code-in", () => {
    for (const program of LEGACY_CODE_IN_PROGRAM_IDS) {
        for (const discriminator of [DB_CODE_IN, DB_CODE_IN_FOR_FREE]) {
            const {onChainPath, metadata} = decodeUserInventoryCodeIn(txWith(program, legacyHead(discriminator)));
            assert.equal(onChainPath, TAIL);
            assert.deepEqual(JSON.parse(metadata), {handle: "IQ6900", type_field: "base64", offset: "146TEhpBUFMEqUPMjj3J"});
        }
    }
});

test("a for-free head ignores its trailing proof", () => {
    const withProof = Buffer.concat([legacyHead(DB_CODE_IN_FOR_FREE), Buffer.from([1, 0, 0, 0]), Buffer.alloc(32, 7)]);
    assert.equal(decodeUserInventoryCodeIn(txWith(LEGACY_CODE_IN_PROGRAM_IDS[0], withProof)).onChainPath, TAIL);
});

test("the legacy layout is only applied to a legacy program", () => {
    const unknown = "11111111111111111111111111111112";
    assert.throws(() => decodeUserInventoryCodeIn(txWith(unknown, legacyHead(DB_CODE_IN))), /instruction not found/);
});
