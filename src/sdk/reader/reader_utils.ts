import {
    type Connection,
    PublicKey,
    type MessageAccountKeys,
    type MessageCompiledInstruction,
    type VersionedTransactionResponse,
} from "@solana/web3.js";
import {
    getSessionPda,
    getUserPda,
    LEGACY_CODE_IN_PROGRAM_IDS,
} from "../../contract";
import {getConnection} from "../utils/connection_helper";
import {createRateLimiter} from "../utils/rate_limiter";
import {resolveSessionConfig, type SessionSpeedOption} from "../utils/session_speed";

import {readerContext} from "./reader_context";

export const CODE_IN_INSTRUCTION_NAMES = [
    "user_inventory_code_in",
    "user_inventory_code_in_for_free",
    "db_code_in",
    "db_instruction_code_in",
    "wallet_connection_code_in",
] as const;

const {instructionCoder} = readerContext;

// db_code_in and db_code_in_for_free of the legacy programs: the inscription's
// head, args (handle, tail_tx, type_field, offset). db_code_in kept its
// discriminator when its args changed, so these are matched before the coder.
const LEGACY_HEAD_DISCRIMINATORS = [
    Buffer.from([38, 100, 165, 242, 99, 137, 206, 108]),
    Buffer.from([222, 10, 161, 143, 232, 225, 215, 19]),
];

// A legacy instruction in today's shape. The head becomes a
// user_inventory_code_in whose on_chain_path is the chunk chain's tail and
// whose metadata keeps the old fields; send_code never changed, so the chunks
// decode as they are.
const decodeLegacyInstruction = (
    data: Buffer,
): ReturnType<typeof instructionCoder.decode> => {
    if (!LEGACY_HEAD_DISCRIMINATORS.some((head) => head.equals(data.subarray(0, 8)))) {
        return instructionCoder.decode(data);
    }
    let offset = 8;
    const readString = () => {
        const length = data.readUInt32LE(offset);
        offset += 4 + length;
        return data.subarray(offset - length, offset).toString("utf8");
    };
    const handle = readString();
    const tailTx = readString();
    return {
        name: "user_inventory_code_in",
        data: {
            on_chain_path: tailTx,
            metadata: JSON.stringify({handle, type_field: readString(), offset: readString()}),
        },
    };
};

export const decodeReaderInstruction = (
    ix: MessageCompiledInstruction,
    accountKeys: MessageAccountKeys,
): ReturnType<typeof instructionCoder.decode> | null => {
    const programId = accountKeys.get(ix.programIdIndex);
    if (!programId) {
        return null;
    }
    if (programId.equals(readerContext.anchorProgramId)) {
        return instructionCoder.decode(Buffer.from(ix.data));
    }
    if (LEGACY_CODE_IN_PROGRAM_IDS.includes(programId.toBase58())) {
        return decodeLegacyInstruction(Buffer.from(ix.data));
    }
    return null;
};

// ----- user_inventory_code_in decoding -----
export const decodeUserInventoryCodeIn = (
    tx: VersionedTransactionResponse,
): { onChainPath: string; metadata: string } => {
    const message = tx.transaction.message;
    const accountKeys = message.getAccountKeys();

    for (const ix of message.compiledInstructions) {
        const decoded = decodeReaderInstruction(ix, accountKeys);
        if (!decoded) {
            continue;
        }
        if (CODE_IN_INSTRUCTION_NAMES.includes(decoded.name as any)) {
            const data = decoded.data as { on_chain_path: string; metadata: string };
            return {onChainPath: data.on_chain_path, metadata: data.metadata};
        }
    }
    throw new Error("user_inventory_code_in instruction not found");
};

// ----- user_inventory_code_in metadata parsing -----
export const extractCodeInPayload = (
    tx: VersionedTransactionResponse,
): { onChainPath: string; metadata: string; inlineData: string | null } => {
    const {onChainPath, metadata} = decodeUserInventoryCodeIn(tx);
    if (onChainPath.length > 0) {
        return {onChainPath, metadata, inlineData: null};
    }

    let data: string | null = null;
    let cleanedMetadata = metadata;
    try {
        const parsed = JSON.parse(metadata) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            if (Object.prototype.hasOwnProperty.call(parsed, "data")) {
                const dataValue = parsed.data;
                delete parsed.data;
                cleanedMetadata = JSON.stringify(parsed);
                if (typeof dataValue === "string") {
                    data = dataValue;
                } else if (dataValue !== undefined && dataValue !== null) {
                    data = JSON.stringify(dataValue);
                }
            }
        }
    } catch {
        // ignore malformed metadata
    }
    return {onChainPath, metadata: cleanedMetadata, inlineData: data};
};

// ----- account transaction & list fetchers -----
export async function fetchAccountTransactions( // this use for bringing the db pda list, session chunk list, friend list , we dont check data here bacause it increases rpc call
    account: string | PublicKey,
    options: { before?: string; limit?: number } = {},
    connection?: Connection,
) {
    const {before, limit} = options;
    if (typeof limit === "number" && limit <= 0) {
        return [];
    }

    const pubkey = typeof account === "string" ? new PublicKey(account) : account;
    return (connection ?? getConnection()).getSignaturesForAddress(pubkey, {before, limit});
}

export async function getSessionPdaList(
    userPubkey: string,
    connection?: Connection,
): Promise<string[]> {
    const conn = connection ?? getConnection();
    const user = new PublicKey(userPubkey);
    const programId = readerContext.anchorProgramId;
    const userState = getUserPda(user, programId);
    const info = await conn.getAccountInfo(userState);
    if (!info) {
        throw new Error("user_state not found");
    }
    const decoded = readerContext.accountCoder.decode("UserState", info.data) as {
        total_session_files: { toString(): string };
    };
    const totalSessionFiles = BigInt(decoded.total_session_files.toString());
    const sessions: string[] = [];

    for (let seq = BigInt(0); seq < totalSessionFiles; seq += BigInt(1)) {
        const session = getSessionPda(user, seq, programId);
        sessions.push(session.toBase58());
    }
    return sessions;
}

// ----- connection list fetcher -----
export async function fetchUserConnections(
    userPubkey: PublicKey | string,
    options?: {
        limit?: number;
        before?: string;
        speed?: SessionSpeedOption;
    },
    connection?: Connection,
): Promise<
    Array<{
        dbRootId: string;
        connectionPda: string;
        partyA: string;
        partyB: string;
        status: "pending" | "approved" | "blocked";
        requester: "a" | "b";
        blocker: "a" | "b" | "none";
        timestamp?: number;
    }>
> {
    const {decodeConnectionMeta, resolveConnectionStatus} = await import("../utils/global_fetch");

    const connectionAccountIndex = readerContext.idl.instructions
        .find(ix => ix.name === "request_connection")?.accounts
        .findIndex(account => account.name === "connection_table");
    if (connectionAccountIndex === undefined || connectionAccountIndex < 0) {
        throw new Error("request_connection IDL is missing connection_table");
    }

    // 1. Calculate UserState PDA
    const programId = readerContext.anchorProgramId;
    const pubkey = typeof userPubkey === "string" ? new PublicKey(userPubkey) : userPubkey;
    const userState = getUserPda(pubkey, programId);

    // 2. Fetch transaction history
    const {before, limit} = options ?? {};
    const signatures = await fetchAccountTransactions(userState, {before, limit}, connection);

    // 3. Create rate limiter based on speed profile
    const profile = resolveSessionConfig(options?.speed);
    const rateLimiter = createRateLimiter(profile.maxRps);

    // 4. Filter request_connection instructions and collect Connection PDA addresses
    const connectionPdaSet = new Set<string>();
    const connectionPdaData: Array<{
        connectionPda: PublicKey;
        timestamp?: number;
    }> = [];

    for (const sig of signatures) {
        if (rateLimiter) {
            await rateLimiter.wait();
        }
        const conn = connection ?? getConnection();
        let tx: VersionedTransactionResponse | null;
        try {
            tx = await conn.getTransaction(sig.signature, {
                maxSupportedTransactionVersion: 1,
            });
        } catch {
            continue;
        }
        if (!tx) {
            continue;
        }

        const message = tx.transaction.message;
        const accountKeys = message.getAccountKeys();

        for (const ix of message.compiledInstructions) {
            const decoded = decodeReaderInstruction(ix, accountKeys);
            if (!decoded || decoded.name !== "request_connection") {
                continue;
            }

            // Resolve the account position from the same IDL used to decode the instruction.
            const connectionTablePubkey = accountKeys.get(ix.accountKeyIndexes[connectionAccountIndex]);
            if (!connectionTablePubkey) {
                continue;
            }

            const pdaKey = connectionTablePubkey.toBase58();
            if (!connectionPdaSet.has(pdaKey)) {
                connectionPdaSet.add(pdaKey);
                connectionPdaData.push({
                    connectionPda: connectionTablePubkey,
                    timestamp: sig.blockTime ?? undefined,
                });
            }
        }
    }

    // 5. Fetch Connection PDA data with rate limiting
    const conn = connection ?? getConnection();
    const connections = await Promise.all(
        connectionPdaData.map(async ({connectionPda, timestamp}) => {
            if (rateLimiter) {
                await rateLimiter.wait();
            }

            try {
                const info = await conn.getAccountInfo(connectionPda);
                if (!info) {
                    return null;
                }

                // Decode all info from Connection PDA
                const meta = decodeConnectionMeta(info.data);
                const partyA = meta.partyA.toBase58();
                const partyB = meta.partyB.toBase58();

                const status = resolveConnectionStatus(meta.status) as "pending" | "approved" | "blocked";

                const requester: "a" | "b" = meta.requester === 0 ? "a" : "b";
                const blocker: "a" | "b" | "none" =
                    meta.blocker === 0 ? "a" :
                    meta.blocker === 1 ? "b" : "none";

                return {
                    dbRootId: meta.dbRootId,
                    connectionPda: connectionPda.toBase58(),
                    partyA,
                    partyB,
                    status,
                    requester,
                    blocker,
                    timestamp,
                };
            } catch {
                return null;
            }
        }),
    );

    return connections.filter((c) => c !== null) as Array<{
        dbRootId: string;
        connectionPda: string;
        partyA: string;
        partyB: string;
        status: "pending" | "approved" | "blocked";
        requester: "a" | "b";
        blocker: "a" | "b" | "none";
        timestamp?: number;
    }>;
}
