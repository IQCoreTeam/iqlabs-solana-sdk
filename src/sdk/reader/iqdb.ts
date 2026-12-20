import {Connection, PublicKey} from "@solana/web3.js";

import {
    getConnectionTablePda,
    getDbRootPda,
} from "../../contract";
import {getConnection} from "../utils/connection_helper";
import {decodeConnectionMeta, resolveConnectionStatus} from "../utils/global_fetch";
import {createRateLimiter} from "../utils/rate_limiter";
import {resolveSessionConfig, type SessionSpeedOption} from "../utils/session_speed";
import {deriveDmSeed, toSeedBytes} from "../utils/seed";
import {readCodeIn} from "./read_code_in";
import {readerContext} from "./reader_context";
import {fetchAccountTransactions} from "./reader_utils";

export async function readConnection(
    dbRootId: Uint8Array<any> | string,
    partyA: string,
    partyB: string,
    connection?: Connection,
): Promise<{
    status: "pending" | "approved" | "blocked" | "unknown";
    requester: "a" | "b";
    blocker: "a" | "b" | "none";
}> {
    const conn = connection ?? getConnection();
    const dbRootSeed = toSeedBytes(dbRootId);
    const programId = readerContext.anchorProgramId;
    const dbRoot = getDbRootPda(dbRootSeed, programId);
    const connectionSeed = deriveDmSeed(partyA, partyB);
    const connectionTable = getConnectionTablePda(
        dbRoot,
        connectionSeed,
        programId,
    );
    const info = await conn.getAccountInfo(connectionTable);
    if (!info) {
        throw new Error("connection table not found");
    }
    const meta = decodeConnectionMeta(info.data);
    const status = resolveConnectionStatus(meta.status);
    const requester = meta.requester === 0 ? "a" : "b";
    const blocker =
        meta.blocker === 0 ? "a" : meta.blocker === 1 ? "b" : "none";

    return {
        status: status as "pending" | "approved" | "blocked" | "unknown",
        requester,
        blocker,
    };
}

export async function getTablelistFromRoot(
    connection: Connection,
    dbRootId: Uint8Array | string,
) {
    const programId = readerContext.anchorProgramId;
    const dbRootSeed = toSeedBytes(dbRootId);
    const dbRoot = getDbRootPda(dbRootSeed, programId);
    const info = await connection.getAccountInfo(dbRoot);
    if (!info) {
        return {
            rootPda: dbRoot,
            creator: null,
            tableSeeds: [] as string[],
            globalTableSeeds: [] as string[],
        };
    }
    const decoded = readerContext.accountCoder.decode("DbRoot", info.data) as any;
    const creator = decoded?.creator
        ? new PublicKey(decoded.creator).toBase58()
        : null;
    const toHex = (value: any) => {
        if (value instanceof Uint8Array) {
            return Buffer.from(value).toString("hex");
        }
        if (Array.isArray(value)) {
            return Buffer.from(value).toString("hex");
        }
        if (value?.data && Array.isArray(value.data)) {
            return Buffer.from(value.data).toString("hex");
        }
        return "";
    };
    const rawTableSeeds =
        decoded.table_seeds ??
        decoded.tableSeeds ??
        decoded.table_names ??
        decoded.tableNames ??
        [];
    const rawGlobalSeeds =
        decoded.global_table_seeds ??
        decoded.globalTableSeeds ??
        decoded.global_table_names ??
        decoded.globalTableNames ??
        [];
    const tableSeeds = rawTableSeeds.map((value: any) => toHex(value));
    const globalTableSeeds = rawGlobalSeeds.map((value: any) => toHex(value));
    return {
        rootPda: dbRoot,
        creator,
        tableSeeds,
        globalTableSeeds,
    };
}

// TODO: Add a variant that reads both table rows and instructions, with optional sorting.
export async function readTableRows(
    account: PublicKey | string,
    options: { before?: string; limit?: number; signatures?: string[]; speed?: SessionSpeedOption } = {},
    connection?: Connection,
): Promise<Array<Record<string, unknown>>> {
    const {before, limit, signatures: preloadedSigs, speed} = options;
    const signatures = preloadedSigs
        ? preloadedSigs.map(s => ({signature: s}))
        : await fetchAccountTransactions(account, {before, limit}, connection);
    const limiter = createRateLimiter(resolveSessionConfig(speed).maxRps);
    const rows: Array<Record<string, unknown>> = [];

    for (const sig of signatures) {
        if (limiter) {
            await limiter.wait();
        }
        let result: {data: string | null; metadata: string};//data { SESSIONPDA:NDJKFNDJNKFJAFDDSFADF} metadata{file name filetype etc
        try {
            result = await readCodeIn(sig.signature, speed, undefined, connection);
        } catch (err) {
            if (
                err instanceof Error &&
                err.message.includes("user_inventory_code_in instruction not found")
            ) {
                continue;
            }
            throw err;
        }
        const {data, metadata} = result;
        if (!data) {
            rows.push({signature: sig.signature, metadata, data: null});
            continue;
        }
        try {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                rows.push({...parsed, __txSignature: sig.signature});
                continue;
            }
        } catch {
            // fallthrough
        }
        rows.push({signature: sig.signature, metadata, data});
    }

    return rows;
}

export async function collectSignatures(
    account: PublicKey | string,
    maxSignatures?: number,
    connection?: Connection,
): Promise<string[]> {
    const pubkey = typeof account === "string" ? new PublicKey(account) : account;
    const conn = connection ?? getConnection();
    const result: string[] = [];
    let before: string | undefined;
    let hasMore = true;

    while (hasMore) {
        const page = await conn.getSignaturesForAddress(pubkey, {
            limit: 1000,
            before,
        });
        for (const entry of page) {
            result.push(entry.signature);
        }
        hasMore = page.length === 1000;
        if (hasMore) {
            before = page[page.length - 1].signature;
        }
        if (maxSignatures && result.length >= maxSignatures) {
            return result.slice(0, maxSignatures);
        }
    }

    return result;
}
