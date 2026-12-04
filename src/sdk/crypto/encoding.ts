/** Convert hex string to Uint8Array */
export function hexToBytes(hex: string): Uint8Array {
    const len = hex.length >> 1;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}

/** Convert Uint8Array to hex string */
export function bytesToHex(buf: Uint8Array): string {
    return Array.from(buf)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}

export function validatePubKey(hex: string, label: string): Uint8Array {
    if (!/^[0-9a-f]{64}$/i.test(hex)) {
        throw new Error(`${label}: must be 64 hex chars (32 bytes), got ${hex.length}`);
    }
    const bytes = hexToBytes(hex);
    if (bytes.every((b) => b === 0)) {
        throw new Error(`${label}: zero key is not valid`);
    }
    return bytes;
}

/** Convert Uint8Array to standard Base64 string (browser + Node safe). */
export function bytesToBase64(buf: Uint8Array): string {
    if (typeof Buffer !== "undefined") {
        return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("base64");
    }
    let binary = "";
    for (let i = 0; i < buf.length; i++) binary += String.fromCharCode(buf[i]);
    return btoa(binary);
}

/** Convert Base64 string to Uint8Array (strict validation, browser + Node safe). */
export function base64ToBytes(b64: string, label = "base64"): Uint8Array {
    if (typeof b64 !== "string" || b64.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
        throw new Error(`${label}: invalid base64 string`);
    }
    if (typeof Buffer !== "undefined") {
        return new Uint8Array(Buffer.from(b64, "base64"));
    }
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

export function validateFixedBytes(bytes: Uint8Array, expectedLen: number, label: string, rejectZero = false): Uint8Array {
    if (bytes.length !== expectedLen) {
        throw new Error(`${label}: expected ${expectedLen} bytes, got ${bytes.length}`);
    }
    if (rejectZero && bytes.every((b) => b === 0)) {
        throw new Error(`${label}: zero bytes are not valid`);
    }
    return bytes;
}
