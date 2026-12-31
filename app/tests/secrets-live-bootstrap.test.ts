// tests/secrets-live-bootstrap.test.ts — SCOPE encrypted secrets against the
// LIVE-schema database (Taiga SCOPE Story #6 / Task #28, ADR-0034). Proves
// migration v18 (lib/scope-db.mjs) creates dek_registry/secrets on the OLD
// migration-owned schema, that bootstrapLiveSecrets() never touches the
// NEW-schema tables src/db/bootstrap.ts owns, and that the resulting
// SecretStore round-trips end to end. Every key/db here is generated inside
// an isolated temp dir — never SCOPE_MASTER_KEY_PATH or the real the operational database.
import { mkdtempSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { pass, fail } from './helpers.mjs';
import { bootstrapLiveSecrets } from '../src/secrets-live-bootstrap.ts';
import { DbDriver } from '../src/db/driver.ts';

console.log('\nsrc/secrets-live-bootstrap.ts — encrypted secrets on the live-schema DB (Task #28)');

async function main() {
  const work = mkdtempSync(join(tmpdir(), 'scope-secrets-live-'));
  const dbPath = join(work, 'scope-test');
  const masterKeyPath = join(work, 'keys', '.master-key');

  const { db, secretStore } = await bootstrapLiveSecrets({ dbPath, masterKeyPath });

  const keyMode = statSync(masterKeyPath).mode & 0o777;
  const dirMode = statSync(dirname(masterKeyPath)).mode & 0o777;
  if (keyMode === 0o600 && dirMode === 0o700) {
    pass(`live bootstrap: master key created with 0600 in a 0700 dir`);
  } else {
    fail(`live bootstrap: wrong permissions — file=${keyMode.toString(8)}, dir=${dirMode.toString(8)}`);
  }

  const dekRows = await db.query('SELECT version, active FROM dek_registry WHERE active IS TRUE');
  if (dekRows.length === 1 && dekRows[0].version === 1) {
    pass('live bootstrap: exactly one active DEK, version 1, in dek_registry on the live-schema DB');
  } else {
    fail(`live bootstrap: expected exactly one active DEK v1, got ${JSON.stringify(dekRows)}`);
  }

  const tables = await db.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name",
  );
  const names = new Set(tables.map((t) => t.name));
  // The live-schema migration (lib/scope-db.mjs) owns these; the NEW schema
  // the canonical PostgreSQL schema uses different, disjoint table names for the same
  // concepts (e.g. its own "postings" set), so their absence here proves
  // bootstrapLiveSecrets() never ran that path. scheduler_jobs is NOT one of
  // these disjoint names: Taiga SCOPE Story #7 / Task #29 (ADR-0035) made it
  // a live-schema table in its own right (lib/scope-db.mjs's
  // create_scheduler_jobs migration), so its presence here is expected, not
  // a leak.
  if (names.has('role_profiles') && names.has('scheduler_occurrences') && names.has('scheduler_jobs') && names.has('secrets') && names.has('dek_registry')) {
    pass('live bootstrap: live-schema tables (role_profiles, scheduler_occurrences, scheduler_jobs) plus secrets/dek_registry all present');
  } else {
    fail(`live bootstrap: unexpected table set: ${[...names].join(', ')}`);
  }
  if (names.has('adapter_manifest')) {
    fail('live bootstrap: new-schema-only table leaked into the live-schema DB');
  } else {
    pass('live bootstrap: no new-schema-only table (adapter_manifest) present — migration engines stayed disjoint');
  }

  await secretStore.putSecret('gmail', 'token', '{"token":"not-a-fake-access-token"}');
  const roundTripped = await secretStore.getSecret('gmail', 'token');
  if (roundTripped === '{"token":"not-a-fake-access-token"}') {
    pass('live bootstrap: SecretStore round-trips a secret on the live-schema DB');
  } else {
    fail(`live bootstrap: round-trip failed, got ${roundTripped}`);
  }
  await db.close();

  // Idempotent: a second bootstrap against the same paths reuses the master
  // key and DEK (no regeneration) and still reads the secret above.
  const { db: db2, secretStore: secretStore2 } = await bootstrapLiveSecrets({ dbPath, masterKeyPath });
  const stillReads = await secretStore2.getSecret('gmail', 'token');
  await db2.close();
  if (stillReads === '{"token":"not-a-fake-access-token"}') {
    pass('live bootstrap: second bootstrap reuses master key/DEK, secret still decrypts');
  } else {
    fail(`live bootstrap: second bootstrap could not decrypt prior secret, got ${stillReads}`);
  }
}

await main().catch((err: any) => {
  console.error(err);
  fail(`unexpected exception: ${err.message}`);
});
