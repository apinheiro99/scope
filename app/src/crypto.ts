// src/crypto.ts — SCOPE envelope-encryption primitives (Taiga SCOPE Story #6
// / Task #26, ADR-0034). AES-256-GCM wrap/unwrap used both to encrypt a DEK
// under the filesystem master key and to encrypt individual secret values
// under the DEK. A single generic encrypt()/decrypt() pair backs both uses —
// ADR-0034 draws no cryptographic distinction between "wrapping a key" and
// "encrypting a secret", both are AES-256-GCM over 32 random bytes of key
// material with a fresh random IV per call.
//
// Master-key bootstrap (generating/loading `SCOPE_MASTER_KEY_PATH`) and DEK
// lifecycle wiring belong to Task #27 (ADR-0034's bootstrap step) — this
// module only supplies the primitives they will call.
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
export const KEY_LENGTH_BYTES = 32;
const IV_LENGTH_BYTES = 12; // GCM standard nonce size

/** Generates 32 random bytes suitable as a master key or a DEK. */
export function generateKey(): Buffer {
  return randomBytes(KEY_LENGTH_BYTES);
}

export interface EncryptedPayload {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
}

/**
 * Encrypts `plaintext` with `key` (must be 32 bytes) under AES-256-GCM, using
 * a fresh random IV. Returns ciphertext, iv, and the authentication tag —
 * all three are required to decrypt and must be stored together.
 */
export function encrypt(key: Buffer, plaintext: Buffer): EncryptedPayload {
  if (key.length !== KEY_LENGTH_BYTES) {
    throw new Error(`crypto: key must be ${KEY_LENGTH_BYTES} bytes, got ${key.length}`);
  }
  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { ciphertext, iv, authTag };
}

/**
 * Decrypts a payload produced by `encrypt()`. A tampered ciphertext, iv, or
 * authTag — or a wrong key — makes `getAuthTag()` verification fail inside
 * `decipher.final()`, which throws. Callers must never treat that throw as
 * "no data" and silently proceed; ADR-0034 requires it to abort.
 */
export function decrypt(key: Buffer, payload: EncryptedPayload): Buffer {
  if (key.length !== KEY_LENGTH_BYTES) {
    throw new Error(`crypto: key must be ${KEY_LENGTH_BYTES} bytes, got ${key.length}`);
  }
  const decipher = createDecipheriv(ALGORITHM, key, payload.iv);
  decipher.setAuthTag(payload.authTag);
  return Buffer.concat([decipher.update(payload.ciphertext), decipher.final()]);
}

/** Wraps a DEK under the master key. Thin, intention-revealing alias over
 * `encrypt()` for the `dek_registry` write path (Task #27). */
export function wrapDek(masterKey: Buffer, dek: Buffer): EncryptedPayload {
  return encrypt(masterKey, dek);
}

/** Unwraps a DEK previously wrapped by `wrapDek()`. Throws on auth-tag
 * failure — ADR-0034: a wrong/corrupted master key must abort, never be
 * treated as "start fresh". */
export function unwrapDek(masterKey: Buffer, wrapped: EncryptedPayload): Buffer {
  return decrypt(masterKey, wrapped);
}
