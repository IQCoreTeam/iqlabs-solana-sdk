import assert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
import iqlabs from "../../src/index";
import { CHUNK_SIZE_V1 } from "../../src/sdk/constants";

const { crypto } = iqlabs;
const enc = new TextEncoder();
const dec = new TextDecoder();

function flipFirstBase64Char(b64: string): string {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const idx = alphabet.indexOf(b64[0]);
    return alphabet[(idx + 1) % alphabet.length] + b64.slice(1);
}

async function testHybridSingleRoundtripAndTamper() {
    const alice = await crypto.generateHybridKeypair();
    const bob = await crypto.generateHybridKeypair();

    assert.equal(alice.mlkemSeed.length, 64);
    assert.equal(alice.mlkemSecretKey.length, 2400);
    assert.equal(Buffer.from(alice.publicKey.x25519Pub, "base64").length, 32);
    assert.equal(Buffer.from(alice.publicKey.mlkem768Pub, "base64").length, 1184);

    const plaintext = enc.encode("post-quantum confidential IQ inscription payload");
    const envelope = await crypto.hybridEncrypt(bob.publicKey, plaintext);
    assert.equal(envelope.v, 2);
    assert.equal(envelope.alg, "x25519-mlkem768-aes256gcm");
    assert.equal(Buffer.from(envelope.mlkemCt, "base64").length, 1088);

    // Fits comfortably inside ONE txv1 chunk (3,600 B)!
    const wireBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    assert.ok(wireBytes < CHUNK_SIZE_V1, `single hybrid envelope ${wireBytes}B should fit in CHUNK_SIZE_V1 (${CHUNK_SIZE_V1}B)`);

    const decrypted = await crypto.hybridDecrypt(bob, envelope);
    assert.equal(dec.decode(decrypted), dec.decode(plaintext));

    // Wrong keypair rejected
    await assert.rejects(() => crypto.hybridDecrypt(alice, envelope));

    // Tampered ML-KEM ciphertext rejected (implicit rejection -> wrong shared secret -> GCM fail)
    await assert.rejects(() =>
        crypto.hybridDecrypt(bob, { ...envelope, mlkemCt: flipFirstBase64Char(envelope.mlkemCt) }),
    );

    // Tampered ephemeral X25519 pubkey rejected
    await assert.rejects(() =>
        crypto.hybridDecrypt(bob, { ...envelope, x25519EphPub: flipFirstBase64Char(envelope.x25519EphPub) }),
    );

    // Tampered AES ciphertext rejected
    await assert.rejects(() =>
        crypto.hybridDecrypt(bob, { ...envelope, ciphertext: flipFirstBase64Char(envelope.ciphertext) }),
    );

    console.log(`✓ Hybrid X25519+ML-KEM-768 single roundtrip + tamper checks OK (${wireBytes}B <= ${CHUNK_SIZE_V1}B txv1)`);
}

async function testHybridMultiRecipientSolChatDm() {
    const alice = await crypto.generateHybridKeypair();
    const bob = await crypto.generateHybridKeypair();
    const eve = await crypto.generateHybridKeypair();

    const dmMsg = enc.encode(JSON.stringify({ text: "SolChat v2 PQ DM", ts: 1796284800000 }));
    // Deduplication check: passing alice twice still creates only 2 slots
    const envelope = await crypto.hybridMultiEncrypt([alice.publicKey, bob.publicKey, alice.publicKey], dmMsg);
    assert.equal(envelope.v, 2);
    assert.equal(envelope.alg, "x25519-mlkem768-multi-aes256gcm");
    assert.equal(envelope.recipients.length, 2);

    // Both Alice and Bob decrypt
    assert.equal(dec.decode(await crypto.hybridMultiDecrypt(alice, envelope)), dec.decode(dmMsg));
    assert.equal(dec.decode(await crypto.hybridMultiDecrypt(bob, envelope)), dec.decode(dmMsg));

    // Eve rejected
    await assert.rejects(() => crypto.hybridMultiDecrypt(eve, envelope));

    // Reordering / stripping a recipient fails content AAD verification
    await assert.rejects(() =>
        crypto.hybridMultiDecrypt(alice, { ...envelope, recipients: [envelope.recipients[0]] }),
    );

    const dmWireBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    assert.ok(dmWireBytes < CHUNK_SIZE_V1, `2-party PQ DM ${dmWireBytes}B should fit in 1 txv1 chunk (${CHUNK_SIZE_V1}B)`);
    console.log(`✓ Hybrid multi-recipient SolChat DM v2 OK (${dmWireBytes}B <= ${CHUNK_SIZE_V1}B txv1)`);
}

async function testPassphraseDeterministicKeypair() {
    const salt = "0123456789abcdef0123456789abcdef";
    const pass = "correct-horse-quantum-battery-staple";
    const kp1 = await crypto.deriveHybridKeypairFromPassphrase(pass, salt);
    const kp2 = await crypto.deriveHybridKeypairFromPassphrase(pass, salt);
    assert.equal(kp1.keyId, kp2.keyId);
    assert.equal(kp1.publicKey.mlkem768Pub, kp2.publicKey.mlkem768Pub);
    assert.equal(kp1.publicKey.x25519Pub, kp2.publicKey.x25519Pub);

    // Reject weak/short passphrases and low PBKDF2 iterations
    await assert.rejects(() => crypto.deriveHybridKeypairFromPassphrase("short", salt));
    await assert.rejects(() => crypto.deriveHybridKeypairFromPassphrase(pass, salt, 250_000));
    console.log("✓ Deterministic passphrase hybrid keypair + bounds enforcement OK");
}

async function testPasswordV2AndV1Compat() {
    const msg = enc.encode("immutable on-chain secret");
    const v2 = await crypto.passwordEncryptV2("strong-pq-passphrase-2026", msg);
    assert.equal(v2.v, 2);
    assert.equal(v2.iterations, 600_000);
    assert.equal(dec.decode(await crypto.passwordDecryptV2("strong-pq-passphrase-2026", v2)), dec.decode(msg));

    // Reject below OWASP 600k floor on v2 encrypt
    await assert.rejects(() => crypto.passwordEncryptV2("strong-pq-passphrase-2026", msg, { iterations: 250_000 }));

    // Tampering iterations breaks GCM AAD
    await assert.rejects(() =>
        crypto.passwordDecryptV2("strong-pq-passphrase-2026", { ...v2, iterations: 600_001 }),
    );

    // Legacy v1 (250k) remains readable via passwordDecryptV2
    const v1 = await crypto.passwordEncrypt("legacy-pass-2025", msg);
    assert.equal(dec.decode(await crypto.passwordDecryptV2("legacy-pass-2025", v1)), dec.decode(msg));
    console.log("✓ Password v2 (600k PBKDF2 + AAD) + v1 (250k) backward compat OK");
}

async function testNode26Fips203Interop() {
    const anyCrypto = nodeCrypto as unknown as {
        createPublicKey?: typeof nodeCrypto.createPublicKey;
        encapsulate?: (key: nodeCrypto.KeyObject) => { sharedKey: Buffer; ciphertext: Buffer };
    };
    if (typeof anyCrypto.encapsulate !== "function") {
        console.log("ℹ Skipping Node 26 native ML-KEM-768 cross-check (node:crypto.encapsulate unavailable)");
        return;
    }
    // ASN.1 SPKI header for id-alg-ml-kem-768 (OID 2.16.840.1.101.3.4.4.2) + 1184B raw key
    const spkiHeader = Buffer.from("308204b2300b0609608648016503040402038204a100", "hex");
    const kp = await crypto.generateHybridKeypair();
    const rawPub = Buffer.from(kp.publicKey.mlkem768Pub, "base64");
    const spkiDer = Buffer.concat([spkiHeader, rawPub]);
    const pubObj = nodeCrypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });

    // Encapsulate with Node 26 OpenSSL 3.5+ native ML-KEM-768, decapsulate with @noble/post-quantum!
    const { sharedKey, ciphertext } = anyCrypto.encapsulate(pubObj);
    // Import ml_kem768 directly to verify raw shared secret equality
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ml_kem768 } = require("@noble/post-quantum/ml-kem.js");
    const nobleShared = ml_kem768.decapsulate(new Uint8Array(ciphertext), kp.mlkemSecretKey);
    assert.equal(Buffer.compare(sharedKey, Buffer.from(nobleShared)), 0);
    console.log("✓ Cross-implementation FIPS 203 ML-KEM-768 interop (Node 26 OpenSSL 3.5 <-> @noble/post-quantum) OK");
}

async function main() {
    console.log("=== iqlabs-sdk Envelope v2 Hybrid PQ crypto tests ===\n");
    await testHybridSingleRoundtripAndTamper();
    await testHybridMultiRecipientSolChatDm();
    await testPassphraseDeterministicKeypair();
    await testPasswordV2AndV1Compat();
    await testNode26Fips203Interop();
    console.log("\n=== All Envelope v2 Hybrid PQ tests PASSED ===");
}

main().catch((err) => {
    console.error("FAIL:", err);
    process.exit(1);
});
