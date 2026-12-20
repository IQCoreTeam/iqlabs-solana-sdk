import {type Connection} from "@solana/web3.js";
import {getConnection} from "../utils/connection_helper";
import {readUserInventoryCodeInFromTx} from "./reading_flow";
import {type ReadLimits} from "./read_limits";
import {type SessionSpeedOption} from "../utils/session_speed";

export async function readCodeIn(
    txSignature: string,
    speed?: SessionSpeedOption,
    onProgress?: (percent: number) => void,
    connection?: Connection,
    limits?: ReadLimits,
): Promise<{ metadata: string; data: string | null }> {
    const conn = connection ?? getConnection();
    const tx = await conn.getTransaction(txSignature, {
        maxSupportedTransactionVersion: 1,
    });
    if (!tx) {
        throw new Error("transaction not found");
    }

    return await readUserInventoryCodeInFromTx(tx, speed, onProgress, connection, limits);
}
