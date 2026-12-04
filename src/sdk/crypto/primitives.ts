/** Low-level crypto primitives (Web Crypto API). Browser + Node 18+. */

import { hexToBytes, bytesToHex } from "./encoding";

const enc = new TextEncoder();

export const PBKDF2_ITERATIONS_V1 = 250_000;
/** OWASP 2025/2026 minimum for PBKDF2-HMAC-SHA256 on immutable public ciphertexts. */
export const PBKDF2_ITERATIONS_V2 = 600_000;

function getSubtle(): SubtleCrypto {
    const s = globalThis.crypto?.subtle;
    if (!s) throw new Error("Web Crypto API not available (requires browser or Node.js 18+)");
    return s;
}

export function getRandomBytes(n: number): Uint8Array {
    return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

/** Coerce Uint8Array to ArrayBuffer for strict TS compat */
function buf(data: Uint8Array): ArrayBuffer {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

export async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
    const digest = await getSubtle().digest("SHA-256", buf(data));
    return new Uint8Array(digest);
}

export async function hkdfDeriveBytes(
    ikm: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array,
    lengthBytes = 32,
): Promise<Uint8Array> {
    const subtle = getSubtle();
    const key = await subtle.importKey("raw", buf(ikm), "HKDF", false, ["deriveBits"]);
    const bits = await subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: buf(salt), info: buf(info) },
        key,
        lengthBytes * 8,
    );
    return new Uint8Array(bits);
}

export async function hkdfDerive(ikm: Uint8Array, salt: string, info: string): Promise<Uint8Array> {
    return hkdfDeriveBytes(ikm, enc.encode(salt), enc.encode(info), 32);
}

export async function aesEncryptRaw(
    keyBytes: Uint8Array,
    plaintext: Uint8Array,
    aad?: Uint8Array,
): Promise<{ iv: Uint8Array; ciphertext: Uint8Array }> {
    const subtle = getSubtle();
    const key = await subtle.importKey("raw", buf(keyBytes), "AES-GCM", false, ["encrypt"]);
    const iv = getRandomBytes(12);
    const params: AesGcmParams = aad
        ? { name: "AES-GCM", iv: buf(iv), additionalData: buf(aad) }
        : { name: "AES-GCM", iv: buf(iv) };
    const ct = await subtle.encrypt(params, key, buf(plaintext));
    return { iv, ciphertext: new Uint8Array(ct) };
}

export async function aesDecryptRaw(
    keyBytes: Uint8Array,
    iv: Uint8Array,
    ciphertext: Uint8Array,
    aad?: Uint8Array,
): Promise<Uint8Array> {
    const subtle = getSubtle();
    const key = await subtle.importKey("raw", buf(keyBytes), "AES-GCM", false, ["decrypt"]);
    const params: AesGcmParams = aad
        ? { name: "AES-GCM", iv: buf(iv), additionalData: buf(aad) }
        : { name: "AES-GCM", iv: buf(iv) };
    const plain = await subtle.decrypt(params, key, buf(ciphertext));
    return new Uint8Array(plain);
}

export async function aesEncrypt(
    keyBytes: Uint8Array,
    plaintext: Uint8Array,
    aad?: Uint8Array,
): Promise<{ iv: string; ciphertext: string }> {
    const { iv, ciphertext } = await aesEncryptRaw(keyBytes, plaintext, aad);
    return { iv: bytesToHex(iv), ciphertext: bytesToHex(ciphertext) };
}

export async function aesDecrypt(
    keyBytes: Uint8Array,
    ivHex: string,
    ciphertextHex: string,
    aad?: Uint8Array,
): Promise<Uint8Array> {
    return aesDecryptRaw(keyBytes, hexToBytes(ivHex), hexToBytes(ciphertextHex), aad);
}

export async function pbkdf2Derive(
    password: string,
    saltHex: string,
    iterations: number = PBKDF2_ITERATIONS_V1,
): Promise<Uint8Array> {
    if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 10_000_000) {
        throw new Error(`PBKDF2 iterations out of safe bounds: ${iterations}`);
    }
    const subtle = getSubtle();
    const km = await subtle.importKey("raw", buf(enc.encode(password)), "PBKDF2", false, ["deriveKey"]);
    const key = await subtle.deriveKey(
        { name: "PBKDF2", hash: "SHA-256", salt: buf(hexToBytes(saltHex)), iterations },
        km,
        { name: "AES-GCM", length: 256 },
        true,
        ["encrypt", "decrypt"],
    );
    return new Uint8Array(await subtle.exportKey("raw", key));
}
