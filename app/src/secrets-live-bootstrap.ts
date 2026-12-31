// src/secrets-live-bootstrap.ts — SCOPE encrypted-secrets bootstrap for the
// LIVE operational database (Taiga SCOPE Story #6 / Task #28, ADR-0034).
//
// Originally documented as needing a special-cased migration path because
// `src/db/bootstrap.ts`'s full bootstrap() targeted a schema the real
// `app/PostgreSQL` didn't have. That is no longer true (Taiga SCOPE Story
// #9 / Task #37, single-owner cutover, 2026-09-03): `db/postgres/schema.sql`'s
// `migrate()` is now THE canonical, reconciliation-safe migration path for
// the real database, and its own `dek_registry`/`secrets` migration (version
// 10) is identical in shape to what this module used to apply via
// `lib/scope-db.mjs`'s legacy migration v18. This module now just calls the
// canonical `migrate()` directly — no more dynamic import of the legacy
// `.mjs` migration system, no more special-casing.
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import { loadOrCreateMasterKey, loadOrCreateDek } from "./db/bootstrap.ts";
import { SecretStore } from "./secret-store.ts";

const DEFAULT_MASTER_KEY_PATH = process.env.SCOPE_MASTER_KEY_PATH ?? "data/.master-key";

export interface LiveSecretsBootstrapPaths {
  dbPath: string;
  masterKeyPath: string;
}

export interface LiveSecretsBootstrapResult {
  db: DbDriver;
  secretStore: SecretStore;
}

/** Applies the canonical migrate() to `paths.dbPath` (idempotent — same
 * db_migrations-tracked bookkeeping every other DbDriver-based caller
 * shares) and returns a ready-to-use `SecretStore` over the LIVE database,
 * wired with the real unwrapped DEK. Never call this against a
 * throwaway/sandbox path in tests that must not touch the real master key —
 * override both `dbPath` and `masterKeyPath`. */
export async function bootstrapLiveSecrets(
  overrides: Partial<LiveSecretsBootstrapPaths> = {},
): Promise<LiveSecretsBootstrapResult> {
  const dbPath = overrides.dbPath ?? runtimeDatabaseTarget();
  const masterKeyPath = overrides.masterKeyPath ?? DEFAULT_MASTER_KEY_PATH;

  const db = new DbDriver(dbPath);
  try {
    const masterKey = loadOrCreateMasterKey(masterKeyPath);
    const { dek, version } = await loadOrCreateDek(db, masterKey, masterKeyPath);
    const secretStore = new SecretStore(db, dek, version);
    return { db, secretStore };
  } catch (err) {
    await db.close();
    throw err;
  }
}
