// src/secret-store.ts — SCOPE encrypted secret storage (Taiga SCOPE Story #6
// / Task #26, ADR-0034). Intent-named operations over the `secrets` table
// (schema baseline: Story #4 migration `10_secrets`), namespaced by `scope`
// so different providers/consumers never collide on the same `key`. Every
// value at rest is AES-256-GCM ciphertext under the active DEK — plaintext
// exists only in the return value of `getSecret()` and the argument of
// `putSecret()`, never logged, never persisted unencrypted.
//
// The DEK itself (unwrapped, in-memory only per ADR-0034) is supplied by the
// caller at construction time; loading/unwrapping it from `dek_registry` via
// the master key is Task #27's bootstrap wiring, not this module's concern.
import type { DbDriver } from "./db/driver.ts";
import { encrypt, decrypt, type EncryptedPayload } from "./crypto.ts";

interface SecretRow {
  ciphertext: Uint8Array;
  iv: Uint8Array;
  auth_tag: Uint8Array;
  dek_version: number;
}

export class SecretStore {
  private readonly db: DbDriver;
  private readonly dek: Buffer;
  private readonly dekVersion: number;

  /** `dek` must be the unwrapped, active DEK; `dekVersion` must match the
   * `dek_registry.version` it was unwrapped from — every secret written
   * through this instance is tagged with that version so a future rotation
   * can identify which secrets still need re-encryption. */
  constructor(db: DbDriver, dek: Buffer, dekVersion: number) {
    this.db = db;
    this.dek = dek;
    this.dekVersion = dekVersion;
  }

  /** Encrypts `plaintext` and upserts it under `(scope, key)`. Never logs
   * `plaintext` — callers must not either. */
  async putSecret(scope: string, key: string, plaintext: string): Promise<void> {
    const { ciphertext, iv, authTag } = encrypt(this.dek, Buffer.from(plaintext, "utf8"));
    const now = new Date().toISOString();
    await this.db.exec(
      `INSERT INTO secrets (scope, key, ciphertext, iv, auth_tag, dek_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, key) DO UPDATE SET
         ciphertext = excluded.ciphertext,
         iv = excluded.iv,
         auth_tag = excluded.auth_tag,
         dek_version = excluded.dek_version,
         updated_at = excluded.updated_at`,
      [scope, key, ciphertext, iv, authTag, this.dekVersion, now, now],
    );
  }

  /** Reads and decrypts the secret at `(scope, key)`, or `null` if absent.
   * A tampered row (ciphertext/iv/auth_tag) or a DEK mismatch throws — never
   * returns silently-wrong plaintext. */
  async getSecret(scope: string, key: string): Promise<string | null> {
    const rows = await this.db.query<SecretRow>(
      "SELECT ciphertext, iv, auth_tag, dek_version FROM secrets WHERE scope = ? AND key = ?",
      [scope, key],
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    if (row.dek_version !== this.dekVersion) {
      throw new Error(
        `secret-store: secret ${scope}/${key} is encrypted under dek_version ${row.dek_version}, ` +
          `but this store holds dek_version ${this.dekVersion}`,
      );
    }
    const payload: EncryptedPayload = {
      ciphertext: Buffer.from(row.ciphertext),
      iv: Buffer.from(row.iv),
      authTag: Buffer.from(row.auth_tag),
    };
    return decrypt(this.dek, payload).toString("utf8");
  }

  /** Deletes the secret at `(scope, key)`, if present. No-op if absent. */
  async deleteSecret(scope: string, key: string): Promise<void> {
    await this.db.exec("DELETE FROM secrets WHERE scope = ? AND key = ?", [scope, key]);
  }
}

export async function readSecretUpdatedAtAsync(db: DbDriver, scope: string, key: string): Promise<string | null> {
  return (await db.query<{ updated_at: string }>("SELECT updated_at FROM secrets WHERE scope = ? AND key = ?", [scope, key]))[0]?.updated_at ?? null;
}
