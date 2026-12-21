/**
 * Password-based encryption (quantum-safe symmetric AES-256-GCM).
 *
 * - v1 (legacy): PBKDF2-SHA256 (250k iterations) -> AES-256-GCM.
 * - v2 (recommended for immutable on-chain ciphertexts):
 *   PBKDF2-SHA256 (>= 600k iterations, OWASP 2025/2026 floor) -> AES-256-GCM
 *   with explicit versioned envelope metadata bound via GCM AAD.
 */

import { bytesToHex } from "./encoding";
import {
    PBKDF2_ITERATIONS_V1,
    PBKDF2_ITERATIONS_V2,
    pbkdf2Derive,
    aesEncrypt,
    aesDecrypt,
    getRandomBytes,
} from "./primitives";

const enc = new TextEncoder();

export interface PasswordEncryptResult {
    salt: string;
    iv: string;
    ciphertext: string;
}

export interface PasswordEncryptV2Result {
    v: 2;
    alg: "aes-256-gcm";
    kdf: "pbkdf2-sha256";
    iterations: number;
    salt: string;
    iv: string;
    ciphertext: string;
}

function buildPasswordV2Aad(iterations: number, saltHex: string): Uint8Array {
    return enc.encode(`iq-sdk:pw:v2:aes-256-gcm:pbkdf2-sha256:${iterations}:${saltHex}`);
}

/** Encrypt plaintext with a password (v1 legacy format, 250k PBKDF2 iterations). */
export async function passwordEncrypt(password: string, plaintext: Uint8Array): Promise<PasswordEncryptResult> {
    const salt = bytesToHex(getRandomBytes(16));
    const aesKey = await pbkdf2Derive(password, salt, PBKDF2_ITERATIONS_V1);
    const { iv, ciphertext } = await aesEncrypt(aesKey, plaintext);
    return { salt, iv, ciphertext };
}

/** Decrypt data encrypted with v1 passwordEncrypt. */
export async function passwordDecrypt(
    password: string,
    saltHex: string,
    ivHex: string,
    ciphertextHex: string,
): Promise<Uint8Array> {
    const aesKey = await pbkdf2Derive(password, saltHex, PBKDF2_ITERATIONS_V1);
    return aesDecrypt(aesKey, ivHex, ciphertextHex);
}

/**
 * Encrypt plaintext with a password using versioned Envelope v2:
 * PBKDF2-HMAC-SHA256 (>= 600,000 iterations) -> AES-256-GCM + AAD.
 */
export async function passwordEncryptV2(
    password: string,
    plaintext: Uint8Array,
    opts?: { iterations?: number },
): Promise<PasswordEncryptV2Result> {
    const iterations = opts?.iterations ?? PBKDF2_ITERATIONS_V2;
    if (!Number.isInteger(iterations) || iterations < PBKDF2_ITERATIONS_V2) {
        throw new Error(
            `passwordEncryptV2 requires >= ${PBKDF2_ITERATIONS_V2} PBKDF2-SHA256 iterations (got ${iterations})`,
        );
    }
    const salt = bytesToHex(getRandomBytes(16));
    const aesKey = await pbkdf2Derive(password, salt, iterations);
    const aad = buildPasswordV2Aad(iterations, salt);
    const { iv, ciphertext } = await aesEncrypt(aesKey, plaintext, aad);
    return {
        v: 2,
        alg: "aes-256-gcm",
        kdf: "pbkdf2-sha256",
        iterations,
        salt,
        iv,
        ciphertext,
    };
}

/** Decrypt either a v2 PasswordEncryptV2Result or a legacy v1 PasswordEncryptResult. */
export async function passwordDecryptV2(
    password: string,
    envelope: PasswordEncryptV2Result | PasswordEncryptResult,
): Promise<Uint8Array> {
    if ("v" in envelope && envelope.v === 2) {
        if (envelope.alg !== "aes-256-gcm" || envelope.kdf !== "pbkdf2-sha256") {
            throw new Error(`Unsupported password envelope v2 suite: ${envelope.alg}/${envelope.kdf}`);
        }
        const aesKey = await pbkdf2Derive(password, envelope.salt, envelope.iterations);
        const aad = buildPasswordV2Aad(envelope.iterations, envelope.salt);
        return aesDecrypt(aesKey, envelope.iv, envelope.ciphertext, aad);
    }
    return passwordDecrypt(password, envelope.salt, envelope.iv, envelope.ciphertext);
}
