import {BN, BorshAccountsCoder, type Idl} from "@coral-xyz/anchor";
import {Connection, PublicKey, SystemProgram} from "@solana/web3.js";

import {
    createInstructionBuilder,
    userInventoryCodeInInstruction,
    getCodeAccountPda,
    getUserInventoryPda,
    PROGRAM_ID,
    getSessionPda,
    getUserPda,
} from "../../contract";
import {
    DEFAULT_IQ_MINT,
    DEFAULT_WRITE_FEE_RECEIVER,
} from "../constants";
import {resolveAssociatedTokenAccount} from "../utils/ata";
import {resolveTxProfile} from "../utils/tx_profile";
import {toWalletSigner, type SignerInput} from "../utils/wallet";
import {ensureUserInitialized, readMagicBytes, sendTx} from "./writer_utils";
import {uploadLinkedList, uploadSession} from "./uploading_methods";
import {type SessionSpeedOption} from "../utils/session_speed";

const IDL = require("../../../idl/code_in.json") as Idl;

function toChunks(data: string | string[], chunkSize: number): string[] {
    if (Array.isArray(data)) return data;
    const totalBytes = Buffer.byteLength(data, "utf8");
    if (totalBytes <= chunkSize) return [data];
    const chunks: string[] = [];
    // Single-byte text (base64, data URLs) splits on the same boundaries by
    // plain slicing; the per-character walk below takes most of a second on a
    // multi-megabyte payload and blocks a browser tab while it runs.
    if (totalBytes === data.length) {
        for (let i = 0; i < data.length; i += chunkSize) chunks.push(data.slice(i, i + chunkSize));
        return chunks;
    }
    let chunk = "";
    let chunkBytes = 0;
    for (const char of data) {
        const charBytes = Buffer.byteLength(char, "utf8");
        if (chunkBytes + charBytes > chunkSize) {
            chunks.push(chunk);
            chunk = char;
            chunkBytes = charBytes;
        } else {
            chunk += char;
            chunkBytes += charBytes;
        }
    }
    if (chunk) {
        chunks.push(chunk);
    }
    return chunks;
}

export async function prepareCodeIn(
    input: {
        connection: Connection;
        signer: SignerInput;
        tpuRelayUrl?: string;
        signal?: AbortSignal;
    },
    data: string | string[],
    filename?: string,
    method = 0,
    filetype = "",
    onProgress?: (percent: number) => void,
    speed?: SessionSpeedOption,
) {
    const {connection, signer} = input;
    const profile = await resolveTxProfile(connection, signer);
    const chunks = toChunks(data, profile.chunkSize);
    const totalChunks = chunks.length;
    if (totalChunks === 0) {
        throw new Error("chunks is empty");
    }
    const wallet = toWalletSigner(signer);

    // Program context + PDAs
    const programId = PROGRAM_ID;

    const builder = createInstructionBuilder(IDL, programId);
    const user = wallet.publicKey;
    const userState = getUserPda(user, programId);
    const codeAccount = getCodeAccountPda(user, programId);
    const userInventory = getUserInventoryPda(user, programId);

    // Ensure user/db accounts exist and are big enough for the active profile
    await ensureUserInitialized(connection, signer, builder, {
        user,
        code_account: codeAccount,
        user_state: userState,
        user_inventory: userInventory,
        system_program: SystemProgram.programId,
    });

    // Resolve session sequence from userState
    let seq = BigInt(0);
    const accountCoder = new BorshAccountsCoder(IDL);
    const info = await connection.getAccountInfo(userState);
    if (info) {
        const decoded = accountCoder.decode("UserState", info.data) as {
            total_session_files: BN;
        };
        seq = BigInt(decoded.total_session_files.toString());
    }

    // File metadata payload
    const magic = readMagicBytes(chunks[0]);
    const resolvedFiletype = filetype || magic.mime;
    const safeFilename = filename ?? `${seq}.${magic.ext}`;
    const baseMetadata = {
        filetype: resolvedFiletype,
        method,
        filename: safeFilename,
        total_chunks: totalChunks,
    };
    const inlineMetadata =
        totalChunks === 1
            ? JSON.stringify({...baseMetadata, data: chunks[0]})
            : "";
    const useInline =
        inlineMetadata.length > 0 &&
        Buffer.byteLength(inlineMetadata, "utf8") <= profile.inlineMaxBytes;
    const metadata = useInline ? inlineMetadata : JSON.stringify(baseMetadata);

    // Upload chunks (linked-list vs session)
    let onChainPath = "";
    const useSession = !useInline && totalChunks >= profile.linkedListThreshold;
    let sessionAccount: PublicKey | undefined;
    let sessionFinalize: { seq: BN; total_chunks: number } | null = null;

    if (!useInline) { // useInline = data + metadata fits profile.inlineMaxBytes
        if (!useSession) { // useSession = chunk count >= profile.linkedListThreshold
            onChainPath = await uploadLinkedList(
                connection,
                signer,
                builder,
                user,
                codeAccount,
                chunks,
                method,
                onProgress,
                {speed}
            );
        } else {
            // an interrupted upload is resumed in the session it opened,
            // which sits one behind the counter read above
            const uploaded = await uploadSession(
                connection,
                signer,
                builder,
                programId,
                user,
                userState,
                seq,
                chunks,
                method,
                {onProgress, speed, tpuRelayUrl: input.tpuRelayUrl, signal: input.signal},
            );
            onChainPath = uploaded.session;
            seq = uploaded.seq;
            sessionAccount = getSessionPda(user, seq, programId);
            sessionFinalize = {
                seq: new BN(seq.toString()),
                total_chunks: totalChunks,
            };
        }
    }

    // Finalize with user_inventory_code_in (fee handled on-chain)
    const feeReceiver = new PublicKey(DEFAULT_WRITE_FEE_RECEIVER);
    const isDirectPath = !useSession && onChainPath.length === 0;
    const iqAta = isDirectPath
        ? await resolveAssociatedTokenAccount(
              connection,
              user,
              new PublicKey(DEFAULT_IQ_MINT),
              false,
          )
        : null;

    return {
        builder,
        user,
        userInventory,
        onChainPath,
        metadata,
        sessionAccount,
        sessionFinalize,
        feeReceiver,
        iqAta,
    };
}

export async function codeIn(
    input: {
        connection: Connection;
        signer: SignerInput;
        tpuRelayUrl?: string;
        signal?: AbortSignal;
    },
    data: string | string[],
    filename?: string,
    method = 0,
    filetype = "",
    onProgress?: (percent: number) => void,
    speed?: SessionSpeedOption,
) {
    const {
        builder,
        user,
        userInventory,
        onChainPath,
        metadata,
        sessionAccount,
        sessionFinalize,
        feeReceiver,
        iqAta,
    } = await prepareCodeIn(
        input,
        data,
        filename,
        method,
        filetype,
        onProgress,
        speed,
    );
    const dbIx = userInventoryCodeInInstruction(
        builder,
        {
            user,
            user_inventory: userInventory,
            system_program: SystemProgram.programId,
            receiver: feeReceiver,
            session: sessionAccount,
            iq_ata: iqAta ?? undefined,
        },
        {on_chain_path: onChainPath, metadata, session: sessionFinalize},
    );

    const signature = await sendTx(input.connection, input.signer, dbIx);
    if (onProgress) {
        onProgress(100);
    }
    return signature;
}
