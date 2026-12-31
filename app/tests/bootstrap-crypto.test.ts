// tests/bootstrap-crypto.test.ts — SCOPE bootstrap master key + DEK (Taiga
// SCOPE Story #6 / Task #27, ADR-0034). Proves the Task's Acceptance /
// Evidence directly: fresh bootstrap creates the master key and the active
// DEK with correct permissions; a deliberately corrupted wrapped DEK aborts
// the start instead of regenerating; a second bootstrap reuses the existing
// master key and DEK. Every key here is generated inside an isolated temp
// dir — never `SCOPE_MASTER_KEY_PATH` or any real key.
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { pass, fail } from './helpers.mjs';
import { bootstrap } from '../src/db/bootstrap.ts';
import { DbDriver } from '../src/db/driver.ts';

console.log('\nsrc/db/bootstrap.ts — master key + DEK bootstrap (ADR-0034, Task #27)');

const manifestPath = join(process.cwd(), 'config', 'adapter-manifest.json');

async function main() {
  // 1. Fresh bootstrap: master key + active DEK created with correct perms.
  const work = mkdtempSync(join(tmpdir(), 'scope-bootstrap-crypto-'));
  const dbPath = join(work, 'scope-test');
  const masterKeyPath = join(work, 'keys', '.master-key');

  const { db, secretStore } = await bootstrap({ dbPath, masterKeyPath, manifestPath });

  const keyMode = statSync(masterKeyPath).mode & 0o777;
  const dirMode = statSync(dirname(masterKeyPath)).mode & 0o777;
  if (keyMode === 0o600 && dirMode === 0o700) {
    pass(`bootstrap: master key created with 0600 in a 0700 dir (got file=${keyMode.toString(8)}, dir=${dirMode.toString(8)})`);
  } else {
    fail(`bootstrap: wrong permissions — file=${keyMode.toString(8)}, dir=${dirMode.toString(8)}`);
  }

  const dekRows = await db.query('SELECT version, active FROM dek_registry WHERE active IS TRUE');
  if (dekRows.length === 1 && dekRows[0].version === 1) {
    pass('bootstrap: exactly one active DEK, version 1, persisted in dek_registry');
  } else {
    fail(`bootstrap: expected exactly one active DEK v1, got ${JSON.stringify(dekRows)}`);
  }

  // 2. The returned SecretStore is immediately usable end-to-end.
  await secretStore.putSecret('test-scope', 'test-key', 'super-secret-value');
  const roundTripped = await secretStore.getSecret('test-scope', 'test-key');
  if (roundTripped === 'super-secret-value') {
    pass('bootstrap: SecretStore returned by bootstrap() round-trips a secret correctly');
  } else {
    fail(`bootstrap: SecretStore round-trip failed, got ${roundTripped}`);
  }
  await db.close();

  // 3. Second bootstrap against the same paths reuses the same master key
  //    and the same DEK (no regeneration, no version bump).
  const masterKeyBefore = readFileSync(masterKeyPath);
  const { db: db2, secretStore: secretStore2 } = await bootstrap({ dbPath, masterKeyPath, manifestPath });
  const masterKeyAfter = readFileSync(masterKeyPath);
  const dekRows2 = await db2.query('SELECT version, active FROM dek_registry WHERE active IS TRUE');
  const stillReadsOldSecret = await secretStore2.getSecret('test-scope', 'test-key');
  await db2.close();

  if (
    Buffer.compare(masterKeyBefore, masterKeyAfter) === 0 &&
    dekRows2.length === 1 &&
    dekRows2[0].version === 1 &&
    stillReadsOldSecret === 'super-secret-value'
  ) {
    pass('bootstrap: second bootstrap reuses the existing master key and DEK (idempotent, secret still decryptable)');
  } else {
    fail('bootstrap: second bootstrap changed the master key or DEK, or broke decryption of an existing secret');
  }

  rmSync(work, { recursive: true, force: true });

  // 4. Corrupted wrapped DEK aborts the start instead of regenerating.
  const corruptWork = mkdtempSync(join(tmpdir(), 'scope-bootstrap-crypto-corrupt-'));
  const corruptDbPath = join(corruptWork, 'scope-test');
  const corruptMasterKeyPath = join(corruptWork, '.master-key');

  const { db: seedDb } = await bootstrap({ dbPath: corruptDbPath, masterKeyPath: corruptMasterKeyPath, manifestPath });
  await seedDb.exec("UPDATE dek_registry SET wrapped_dek = decode('DEADBEEF','hex') WHERE active IS TRUE");
  await seedDb.close();

  let aborted = false;
  let regeneratedInstead = false;
  try {
    await bootstrap({ dbPath: corruptDbPath, masterKeyPath: corruptMasterKeyPath, manifestPath });
  } catch (err) {
    aborted = true;
    if (!/unwrap/i.test(String(err.message))) {
      fail(`bootstrap: aborted but with an unclear error message: ${err.message}`);
    }
  }
  if (!aborted) {
    const check = new DbDriver(corruptDbPath);
    const rows = await check.query('SELECT COUNT(*) AS n FROM dek_registry');
    await check.close();
    regeneratedInstead = rows[0].n > 1;
  }
  if (aborted && !regeneratedInstead) {
    pass('bootstrap: a corrupted wrapped DEK aborts the start with a clear error instead of regenerating');
  } else {
    fail(`bootstrap: corrupted DEK did not abort as expected (aborted=${aborted})`);
  }
  rmSync(corruptWork, { recursive: true, force: true });

  // 5. Wrong master key against a persisted DEK also aborts, never regenerates.
  const wrongWork = mkdtempSync(join(tmpdir(), 'scope-bootstrap-crypto-wrongkey-'));
  const wrongDbPath = join(wrongWork, 'scope-test');
  const wrongMasterKeyPath = join(wrongWork, '.master-key');
  const { db: wrongSeedDb } = await bootstrap({ dbPath: wrongDbPath, masterKeyPath: wrongMasterKeyPath, manifestPath });
  await wrongSeedDb.close();

  // Swap in a different, well-formed 32-byte master key (still sandboxed).
  writeFileSync(wrongMasterKeyPath, Buffer.alloc(32, 7));
  let wrongKeyAborted = false;
  try {
    await bootstrap({ dbPath: wrongDbPath, masterKeyPath: wrongMasterKeyPath, manifestPath });
  } catch {
    wrongKeyAborted = true;
  }
  if (wrongKeyAborted) {
    pass('bootstrap: a master key that does not match the persisted DEK aborts the start');
  } else {
    fail('bootstrap: bootstrap did not abort when the master key could not unwrap the persisted DEK');
  }
  rmSync(wrongWork, { recursive: true, force: true });
}

await main().catch((err: any) => {
  fail(`bootstrap-crypto: unexpected error: ${err.stack || err}`);
});
