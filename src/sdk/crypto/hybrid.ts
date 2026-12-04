/**
 * Envelope v2 Hybrid Post-Quantum Encryption: X25519 + ML-KEM-768 (FIPS 203).
 *
 * Designed specifically for immutable on-chain ciphertexts (SolChat DMs, private
 * IQ inscriptions) to eliminate Harvest-Now-Decrypt-Later (HNDL) exposure.
 *
 * CRITICAL KEY-DERIVATION RULE - NEVER DERIVE ML-KEM KEYS FROM `wallet.signMessage`:
 *   Classical wallet signatures (especially EVM RFC 6979 secp256k1, and non-RFC8032 /
 *   MPC / phished Solana signMessage prompts) collapse post-quantum security back to
 *   classical ECC: once a CRQC recovers the wallet's classical private key, it can
 *   reproduce the deterministic wallet signature and reconstruct the ML-KEM private key!
 *
 *   Instead:
 *     1. Generate keys from fresh CSPRNG entropy via `generateHybridKeypair()`, OR
 *     2. Derive deterministic recovery keys from a quantum-safe user passphrase via
 *        `deriveHybridKeypairFromPassphrase()` (PBKDF2-SHA256 >= 600k -> HKDF-SHA256).
 *     3. Use the Solana/EVM wallet ONLY to attest/publish the public key bundle on-chain.
 */

// @ts-ignore - @noble/curves exports require .js suffix for Node CJS compat
import { x25519 } from "@noble/curves/ed25519.js";
// @ts-ignore - @noble/post-quantum exports require .js suffix for Node CJS compat
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import {
    base64ToBytes,
    bytesToBase64,
    bytesToHex,
    validateFixedBytes,
} from "./encoding";
import {
    PBKDF2_ITERATIONS_V2,
    aesDecryptRaw,
    aesEncryptRaw,
    getRandomBytes,
    hkdfDeriveBytes,
    pbkdf2Derive,
    sha256Bytes,
} from "./primitives";

const enc = new TextEncoder();

export const HYBRID_ALG_SINGLE = "x25519-mlkem768-aes256gcm" as const;
export const HYBRID_ALG_MULTI = "x25519-mlkem768-multi-aes256gcm" as const;
export const HYBRID_PUB_ALG = "x25519-mlkem768" as const;

export const X25519_PUB_BYTES = 32;
export const MLKEM768_PUB_BYTES = 1184;
export const MLKEM768_SEED_BYTES = 64;
export const MLKEM768_CT_BYTES = 1088;

const HYBRID_SINGLE_SALT = enc.encode("iq-sdk-hybrid-x25519-mlkem768-v2");
const HYBRID_MULTI_SALT = enc.encode("iq-sdk-hybrid-multi-x25519-mlkem768-v2");
const KEYPAIR_DERIVE_SALT = enc.encode("iq-sdk-hybrid-keypair-v2");

export interface HybridPublicKeyBundle {
    v: 2;
    alg: typeof HYBRID_PUB_ALG;
    /** Base64-encoded 32-byte X25519 public key. */
    x25519Pub: string;
    /** Base64-encoded 1,184-byte FIPS 203 ML-KEM-768 encapsulation key. */
    mlkem768Pub: string;
}

export interface HybridKeypair {
    x25519PrivKey: Uint8Array;
    /** 64-byte FIPS 203 (d || z) seed; never derived from wallet.signMessage. */
    mlkemSeed: Uint8Array;
    mlkemSecretKey: Uint8Array;
    publicKey: HybridPublicKeyBundle;
    /** 16-hex-char SHA-256 fingerprint of (x25519Pub || mlkem768Pub). */
    keyId: string;
}

export interface HybridEncryptV2Result {
    v: 2;
    alg: typeof HYBRID_ALG_SINGLE;
    /** Base64-encoded 32-byte ephemeral X25519 public key. */
    x25519EphPub: string;
    /** Base64-encoded 1,088-byte ML-KEM-768 ciphertext. */
    mlkemCt: string;
    /** Base64-encoded 12-byte AES-GCM IV. */
    iv: string;
    /** Base64-encoded AES-256-GCM ciphertext + 16-byte tag. */
    ciphertext: string;
}

export interface HybridRecipientEntryV2 {
    /** 16-hex-char SHA-256 fingerprint of recipient bundle (avoids exposing full pubkeys per message). */
    kid: string;
    /** Base64-encoded 32-byte ephemeral X25519 public key. */
    x25519EphPub: string;
    /** Base64-encoded 1,088-byte ML-KEM-768 ciphertext. */
    mlkemCt: string;
    /** Base64-encoded 12-byte wrap IV. */
    wrapIv: string;
    /** Base64-encoded AES-256-GCM wrapped 32-byte CEK. */
    wrappedKey: string;
}

export interface HybridMultiEncryptV2Result {
    v: 2;
    alg: typeof HYBRID_ALG_MULTI;
    recipients: HybridRecipientEntryV2[];
    /** Base64-encoded 12-byte content IV. */
    iv: string;
    /** Base64-encoded AES-256-GCM ciphertext + 16-byte tag. */
    ciphertext: string;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((acc, p) => acc + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

function decodeBundle(bundle: HybridPublicKeyBundle): {
    x25519Pub: Uint8Array;
    mlkem768Pub: Uint8Array;
} {
    if (!bundle || bundle.v !== 2 || bundle.alg !== HYBRID_PUB_ALG) {
        throw new Error(`Invalid HybridPublicKeyBundle version/alg: ${bundle?.v}/${bundle?.alg}`);
    }
    const x25519Pub = validateFixedBytes(
        base64ToBytes(bundle.x25519Pub, "x25519Pub"),
        X25519_PUB_BYTES,
        "x25519Pub",
        true,
    );
    const mlkem768Pub = validateFixedBytes(
        base64ToBytes(bundle.mlkem768Pub, "mlkem768Pub"),
        MLKEM768_PUB_BYTES,
        "mlkem768Pub",
        true,
    );
    return { x25519Pub, mlkem768Pub };
}

/** Deterministic 16-hex-char fingerprint identifying a HybridPublicKeyBundle. */
export async function computeHybridKeyId(bundle: HybridPublicKeyBundle): Promise<string> {
    const { x25519Pub, mlkem768Pub } = decodeBundle(bundle);
    const digest = await sha256Bytes(concatBytes(enc.encode("iq-sdk-kid-v2:"), x25519Pub, mlkem768Pub));
    return bytesToHex(digest).slice(0, 16);
}

async function combineHybridSecrets(
    salt: Uint8Array,
    domain: string,
    mlkemShared: Uint8Array,
    x25519Shared: Uint8Array,
    mlkemCt: Uint8Array,
    x25519EphPub: Uint8Array,
    x25519RecipientPub: Uint8Array,
): Promise<Uint8Array> {
    // X-Wing-style hybrid combiner: bind both shared secrets and SHA-256 hash of
    // the full KEM/ECDH transcript (hashed to stay well under WebCrypto's 1,024-byte HKDF info cap).
    const ikm = concatBytes(mlkemShared, x25519Shared);
    const transcriptHash = await sha256Bytes(concatBytes(mlkemCt, x25519EphPub, x25519RecipientPub));
    const info = concatBytes(enc.encode(domain), transcriptHash);
    return hkdfDeriveBytes(ikm, salt, info, 32);
}

async function buildSingleAad(x25519EphPubB64: string, mlkemCtBytes: Uint8Array): Promise<Uint8Array> {
    const ctHash = bytesToHex(await sha256Bytes(mlkemCtBytes));
    return enc.encode(`iq-sdk:v2:${HYBRID_ALG_SINGLE}:${x25519EphPubB64}:${ctHash}`);
}

async function buildWrapAad(kid: string, x25519EphPubB64: string, mlkemCtBytes: Uint8Array): Promise<Uint8Array> {
    const ctHash = bytesToHex(await sha256Bytes(mlkemCtBytes));
    return enc.encode(`iq-sdk:v2:${HYBRID_ALG_MULTI}:wrap:${kid}:${x25519EphPubB64}:${ctHash}`);
}

function buildMultiContentAad(kids: string[]): Uint8Array {
    return enc.encode(`iq-sdk:v2:${HYBRID_ALG_MULTI}:content:${kids.join(",")}`);
}

/**
 * Generate a fresh Hybrid X25519 + ML-KEM-768 keypair from CSPRNG entropy.
 * NEVER derive ML-KEM-768 keys from a classical wallet `signMessage` signature.
 */
export async function generateHybridKeypair(): Promise<HybridKeypair> {
    const x25519PrivKey = getRandomBytes(32);
    const x25519PubBytes = x25519.getPublicKey(x25519PrivKey);
    const mlkemSeed = getRandomBytes(MLKEM768_SEED_BYTES);
    const mlkem = ml_kem768.keygen(mlkemSeed);
    const publicKey: HybridPublicKeyBundle = {
        v: 2,
        alg: HYBRID_PUB_ALG,
        x25519Pub: bytesToBase64(x25519PubBytes),
        mlkem768Pub: bytesToBase64(mlkem.publicKey),
    };
    const keyId = await computeHybridKeyId(publicKey);
    return {
        x25519PrivKey,
        mlkemSeed,
        mlkemSecretKey: mlkem.secretKey,
        publicKey,
        keyId,
    };
}

/**
 * Deterministically derive a Hybrid X25519 + ML-KEM-768 recovery keypair from a
 * high-entropy user passphrase (PBKDF2-SHA256 >= 600k -> HKDF-SHA256).
 *
 * SECURITY RULE: Do NOT pass a classical Ed25519 or EVM secp256k1 wallet signature
 * as `passphrase`; use a user-memorized or randomly generated recovery passphrase.
 */
export async function deriveHybridKeypairFromPassphrase(
    passphrase: string,
    saltHex: string,
    iterations: number = PBKDF2_ITERATIONS_V2,
): Promise<HybridKeypair> {
    if (!passphrase || passphrase.length < 12) {
        throw new Error("Hybrid PQ recovery passphrase must be at least 12 characters");
    }
    if (!Number.isInteger(iterations) || iterations < PBKDF2_ITERATIONS_V2) {
        throw new Error(
            `deriveHybridKeypairFromPassphrase requires >= ${PBKDF2_ITERATIONS_V2} iterations (got ${iterations})`,
        );
    }
    const master = await pbkdf2Derive(passphrase, saltHex, iterations);
    const x25519PrivKey = await hkdfDeriveBytes(master, KEYPAIR_DERIVE_SALT, enc.encode("x25519-priv-v2"), 32);
    const mlkemSeed = await hkdfDeriveBytes(
        master,
        KEYPAIR_DERIVE_SALT,
        enc.encode("mlkem768-seed-v2"),
        MLKEM768_SEED_BYTES,
    );
    const x25519PubBytes = x25519.getPublicKey(x25519PrivKey);
    const mlkem = ml_kem768.keygen(mlkemSeed);
    const publicKey: HybridPublicKeyBundle = {
        v: 2,
        alg: HYBRID_PUB_ALG,
        x25519Pub: bytesToBase64(x25519PubBytes),
        mlkem768Pub: bytesToBase64(mlkem.publicKey),
    };
    const keyId = await computeHybridKeyId(publicKey);
    return {
        x25519PrivKey,
        mlkemSeed,
        mlkemSecretKey: mlkem.secretKey,
        publicKey,
        keyId,
    };
}

/** Encrypt plaintext to a single recipient's Hybrid X25519 + ML-KEM-768 bundle. */
export async function hybridEncrypt(
    recipient: HybridPublicKeyBundle,
    plaintext: Uint8Array,
): Promise<HybridEncryptV2Result> {
    const { x25519Pub: recipientX25519Pub, mlkem768Pub: recipientMlKemPub } = decodeBundle(recipient);

    const ephPriv = getRandomBytes(32);
    const ephPub = x25519.getPublicKey(ephPriv);
    const x25519Shared = x25519.getSharedSecret(ephPriv, recipientX25519Pub);

    const { cipherText: mlkemCt, sharedSecret: mlkemShared } = ml_kem768.encapsulate(recipientMlKemPub);

    const aesKey = await combineHybridSecrets(
        HYBRID_SINGLE_SALT,
        "iq-sdk-hybrid-single-v2:",
        mlkemShared,
        x25519Shared,
        mlkemCt,
        ephPub,
        recipientX25519Pub,
    );
    const x25519EphPubB64 = bytesToBase64(ephPub);
    const aad = await buildSingleAad(x25519EphPubB64, mlkemCt);
    const { iv, ciphertext } = await aesEncryptRaw(aesKey, plaintext, aad);

    return {
        v: 2,
        alg: HYBRID_ALG_SINGLE,
        x25519EphPub: x25519EphPubB64,
        mlkemCt: bytesToBase64(mlkemCt),
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(ciphertext),
    };
}

/** Decrypt a HybridEncryptV2Result using the recipient's HybridKeypair. */
export async function hybridDecrypt(
    keypair: HybridKeypair,
    envelope: HybridEncryptV2Result,
): Promise<Uint8Array> {
    if (!envelope || envelope.v !== 2 || envelope.alg !== HYBRID_ALG_SINGLE) {
        throw new Error(`Unsupported hybrid envelope: ${envelope?.v}/${envelope?.alg}`);
    }
    const ephPub = validateFixedBytes(
        base64ToBytes(envelope.x25519EphPub, "x25519EphPub"),
        X25519_PUB_BYTES,
        "x25519EphPub",
        true,
    );
    const mlkemCt = validateFixedBytes(
        base64ToBytes(envelope.mlkemCt, "mlkemCt"),
        MLKEM768_CT_BYTES,
        "mlkemCt",
    );
    const iv = validateFixedBytes(base64ToBytes(envelope.iv, "iv"), 12, "iv");
    const ct = base64ToBytes(envelope.ciphertext, "ciphertext");

    const { x25519Pub: recipientX25519Pub } = decodeBundle(keypair.publicKey);
    const x25519Shared = x25519.getSharedSecret(keypair.x25519PrivKey, ephPub);
    const mlkemShared = ml_kem768.decapsulate(mlkemCt, keypair.mlkemSecretKey);

    const aesKey = await combineHybridSecrets(
        HYBRID_SINGLE_SALT,
        "iq-sdk-hybrid-single-v2:",
        mlkemShared,
        x25519Shared,
        mlkemCt,
        ephPub,
        recipientX25519Pub,
    );
    const aad = await buildSingleAad(envelope.x25519EphPub, mlkemCt);
    return aesDecryptRaw(aesKey, iv, ct, aad);
}

/**
 * Multi-recipient Hybrid X25519 + ML-KEM-768 encryption (for SolChat v2 DMs & groups).
 * Uses compact Base64 encoding and 16-hex-char recipient key IDs (hiding full pubkeys).
 */
export async function hybridMultiEncrypt(
    recipientBundles: HybridPublicKeyBundle[],
    plaintext: Uint8Array,
): Promise<HybridMultiEncryptV2Result> {
    if (recipientBundles.length === 0) {
        throw new Error("At least one recipient required");
    }

    // Deduplicate recipients by keyId
    const seen = new Map<string, HybridPublicKeyBundle>();
    for (const bundle of recipientBundles) {
        const kid = await computeHybridKeyId(bundle);
        if (!seen.has(kid)) seen.set(kid, bundle);
    }

    const cek = getRandomBytes(32);
    const orderedKids = Array.from(seen.keys());
    const contentAad = buildMultiContentAad(orderedKids);
    const { iv, ciphertext } = await aesEncryptRaw(cek, plaintext, contentAad);

    const recipients: HybridRecipientEntryV2[] = await Promise.all(
        orderedKids.map(async (kid) => {
            const bundle = seen.get(kid)!;
            const { x25519Pub: recipientX25519Pub, mlkem768Pub: recipientMlKemPub } = decodeBundle(bundle);
            const ephPriv = getRandomBytes(32);
            const ephPub = x25519.getPublicKey(ephPriv);
            const x25519Shared = x25519.getSharedSecret(ephPriv, recipientX25519Pub);
            const { cipherText: mlkemCt, sharedSecret: mlkemShared } = ml_kem768.encapsulate(recipientMlKemPub);

            const wrapKey = await combineHybridSecrets(
                HYBRID_MULTI_SALT,
                "iq-sdk-hybrid-wrap-v2:",
                mlkemShared,
                x25519Shared,
                mlkemCt,
                ephPub,
                recipientX25519Pub,
            );
            const x25519EphPubB64 = bytesToBase64(ephPub);
            const wrapAad = await buildWrapAad(kid, x25519EphPubB64, mlkemCt);
            const wrapped = await aesEncryptRaw(wrapKey, cek, wrapAad);
            return {
                kid,
                x25519EphPub: x25519EphPubB64,
                mlkemCt: bytesToBase64(mlkemCt),
                wrapIv: bytesToBase64(wrapped.iv),
                wrappedKey: bytesToBase64(wrapped.ciphertext),
            };
        }),
    );

    return {
        v: 2,
        alg: HYBRID_ALG_MULTI,
        recipients,
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(ciphertext),
    };
}

/** Decrypt a HybridMultiEncryptV2Result using the matching recipient's HybridKeypair. */
export async function hybridMultiDecrypt(
    keypair: HybridKeypair,
    envelope: HybridMultiEncryptV2Result,
): Promise<Uint8Array> {
    if (!envelope || envelope.v !== 2 || envelope.alg !== HYBRID_ALG_MULTI) {
        throw new Error(`Unsupported hybrid multi-recipient envelope: ${envelope?.v}/${envelope?.alg}`);
    }
    const entry = envelope.recipients.find((r) => r.kid === keypair.keyId);
    if (!entry) {
        throw new Error(`No matching recipient entry found for keyId=${keypair.keyId}`);
    }

    const ephPub = validateFixedBytes(
        base64ToBytes(entry.x25519EphPub, "x25519EphPub"),
        X25519_PUB_BYTES,
        "x25519EphPub",
        true,
    );
    const mlkemCt = validateFixedBytes(
        base64ToBytes(entry.mlkemCt, "mlkemCt"),
        MLKEM768_CT_BYTES,
        "mlkemCt",
    );
    const wrapIv = validateFixedBytes(base64ToBytes(entry.wrapIv, "wrapIv"), 12, "wrapIv");
    const wrappedKey = base64ToBytes(entry.wrappedKey, "wrappedKey");

    const { x25519Pub: recipientX25519Pub } = decodeBundle(keypair.publicKey);
    const x25519Shared = x25519.getSharedSecret(keypair.x25519PrivKey, ephPub);
    const mlkemShared = ml_kem768.decapsulate(mlkemCt, keypair.mlkemSecretKey);

    const wrapKey = await combineHybridSecrets(
        HYBRID_MULTI_SALT,
        "iq-sdk-hybrid-wrap-v2:",
        mlkemShared,
        x25519Shared,
        mlkemCt,
        ephPub,
        recipientX25519Pub,
    );
    const wrapAad = await buildWrapAad(entry.kid, entry.x25519EphPub, mlkemCt);
    const cek = await aesDecryptRaw(wrapKey, wrapIv, wrappedKey, wrapAad);

    const iv = validateFixedBytes(base64ToBytes(envelope.iv, "iv"), 12, "iv");
    const ct = base64ToBytes(envelope.ciphertext, "ciphertext");
    const contentAad = buildMultiContentAad(envelope.recipients.map((r) => r.kid));
    return aesDecryptRaw(cek, iv, ct, contentAad);
}
