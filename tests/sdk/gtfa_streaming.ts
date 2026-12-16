import assert from "node:assert/strict";
import {test} from "node:test";
import {Connection, Keypair, PublicKey, Transaction} from "@solana/web3.js";
import {createInstructionBuilder, postChunkInstruction, PROGRAM_ID} from "../../src/contract";
import {readSessionResult} from "../../src/sdk/reader/reading_methods";
import {setRpcUrl} from "../../src/sdk/utils/connection_helper";

const builder = createInstructionBuilder(require("../../idl/code_in.json"), PROGRAM_ID);
const user = Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey;
const session = Keypair.fromSeed(new Uint8Array(32).fill(8)).publicKey;

function sessionAccountData(totalChunks: number, status = 1) {
  const data = Buffer.alloc(14);
  data[8] = 255;
  data.writeUInt32LE(totalChunks, 9);
  data[13] = status;
  return data;
}

function makeRawChunkTx(index: number, chunk: string) {
  const tx = new Transaction({feePayer: user, recentBlockhash: PublicKey.default.toBase58()});
  tx.add(postChunkInstruction(builder, {user, session}, {index, chunk, method: 0, decode_break: 0}));
  const msg = tx.compileMessage();
  return {
    meta: {err: null},
    transaction: {
      message: {
        header: msg.header,
        accountKeys: msg.accountKeys.map((k) => k.toBase58()),
        instructions: msg.instructions,
      },
    },
  };
}

test("readSessionViaGtfa continues past short pages with paginationToken and retries transient 429/502 per page", async () => {
  const originalFetch = globalThis.fetch;
  const originalAccountInfo = Connection.prototype.getAccountInfo;
  const originalSignatures = Connection.prototype.getSignaturesForAddress;

  const pageCalls: Array<string | undefined> = [];
  let page2Attempts = 0;
  let seqFallbackCalled = false;

  try {
    setRpcUrl("https://qa.helius-rpc.com");
    Connection.prototype.getAccountInfo = (async () => ({data: sessionAccountData(3)})) as any;
    Connection.prototype.getSignaturesForAddress = (async () => {
      seqFallbackCalled = true;
      return [];
    }) as any;

    globalThis.fetch = (async (_url: any, init: any) => {
      const parsed = JSON.parse(String(init?.body ?? "{}"));
      const token = parsed.params?.[1]?.paginationToken as string | undefined;
      pageCalls.push(token);

      if (!token) {
        // Short page (< 100 items) with a valid paginationToken must NOT terminate early.
        return new Response(JSON.stringify({
          result: {data: [makeRawChunkTx(0, "hello ")], paginationToken: "cursor-2"},
        }), {headers: {"content-type": "application/json"}});
      }

      if (token === "cursor-2") {
        page2Attempts += 1;
        if (page2Attempts === 1) {
          return new Response("rate limited", {status: 429, headers: {"retry-after": "0"}});
        }
        if (page2Attempts === 2) {
          return new Response("bad gateway", {status: 502, headers: {"retry-after": "0"}});
        }
        return new Response(JSON.stringify({
          result: {
            data: [makeRawChunkTx(1, "solana "), makeRawChunkTx(2, "world")],
            paginationToken: "cursor-3-should-not-be-fetched",
          },
        }), {headers: {"content-type": "application/json"}});
      }

      throw new Error(`unexpected extra page fetch for token=${token}`);
    }) as any;

    const progress: number[] = [];
    const out = await readSessionResult(session.toBase58(), {}, {maxRps: 0, maxConcurrency: 1}, (p) => progress.push(p));
    assert.equal(out.result, "hello solana world");
    assert.equal(seqFallbackCalled, false);
    assert.equal(page2Attempts, 3);
    // Page 1 was fetched once, page 2 retried twice and succeeded, and cursor-3 was skipped via early exit.
    assert.deepEqual(pageCalls, [undefined, "cursor-2", "cursor-2", "cursor-2"]);
    assert.equal(progress[progress.length - 1], 100);
  } finally {
    globalThis.fetch = originalFetch;
    Connection.prototype.getAccountInfo = originalAccountInfo;
    Connection.prototype.getSignaturesForAddress = originalSignatures;
  }
});
