// tests/secret-store.test.mjs — src/secret-store.ts (Taiga SCOPE Story #6 /
// Task #26, ADR-0034): round-trip put/get through the real `secrets` schema
// (migration 10), scope namespacing, tamper detection at the storage layer,
// and a guard that no plaintext value ever appears in the raw DB row. The
// DEK used here is generated in-process — never SCOPE_MASTER_KEY_PATH.
import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { generateKey } from '../src/crypto.ts';
import { SecretStore } from '../src/secret-store.ts';

console.log('\nsrc/secret-store.ts — putSecret/getSecret over the real secrets schema');

async function withStore(fn) {
  const driver = new DbDriver(':memory:');
  const dek = generateKey();
  const now = new Date().toISOString();
  await driver.exec(
    `INSERT INTO dek_registry (version, wrapped_dek, iv, auth_tag, created_at, active)
     VALUES (1, ?, ?, ?, ?, TRUE)`,
    [Buffer.from('n/a'), Buffer.from('n/a'), Buffer.from('n/a'), now],
  );
  const store = new SecretStore(driver, dek, 1);
  try {
    await fn(driver, store);
  } finally {
    await driver.close();
  }
}

async function roundTrip() {
  await withStore(async (_driver, store) => {
    await store.putSecret('gmail', 'refresh_token', 'ya29.super-secret-value');
    const value = await store.getSecret('gmail', 'refresh_token');
    if (value === 'ya29.super-secret-value') {
      pass('putSecret()/getSecret() round-trips plaintext correctly');
    } else {
      fail(`round-trip mismatch: got ${JSON.stringify(value)}`);
    }
  });
}

async function missingSecretReturnsNull() {
  await withStore(async (_driver, store) => {
    const value = await store.getSecret('gmail', 'does_not_exist');
    if (value === null) {
      pass('getSecret() returns null for a missing key');
    } else {
      fail(`expected null, got ${JSON.stringify(value)}`);
    }
  });
}

async function scopeNamespacing() {
  await withStore(async (_driver, store) => {
    await store.putSecret('gmail', 'client_secret', 'gmail-value');
    await store.putSecret('notion', 'client_secret', 'notion-value');
    const gmailValue = await store.getSecret('gmail', 'client_secret');
    const notionValue = await store.getSecret('notion', 'client_secret');
    if (gmailValue === 'gmail-value' && notionValue === 'notion-value') {
      pass('secrets are namespaced by scope — same key, different scopes, no collision');
    } else {
      fail(`scope collision: gmail=${JSON.stringify(gmailValue)} notion=${JSON.stringify(notionValue)}`);
    }
  });
}

async function upsertOverwritesInPlace() {
  await withStore(async (driver, store) => {
    await store.putSecret('gmail', 'refresh_token', 'first-value');
    await store.putSecret('gmail', 'refresh_token', 'second-value');
    const rows = await driver.query('SELECT COUNT(*) AS n FROM secrets WHERE scope = ? AND key = ?', ['gmail', 'refresh_token']);
    const value = await store.getSecret('gmail', 'refresh_token');
    if (rows[0].n === 1 && value === 'second-value') {
      pass('putSecret() upserts in place (UNIQUE(scope, key)) rather than duplicating rows');
    } else {
      fail(`expected 1 row with latest value, got n=${rows[0].n} value=${JSON.stringify(value)}`);
    }
  });
}

async function tamperedRowFailsDecryption() {
  await withStore(async (driver, store) => {
    await store.putSecret('gmail', 'refresh_token', 'protected-value');
    const [row] = await driver.query('SELECT ciphertext FROM secrets WHERE scope = ? AND key = ?', ['gmail', 'refresh_token']);
    const tampered = Buffer.from(row.ciphertext);
    tampered[0] ^= 0xff;
    await driver.exec('UPDATE secrets SET ciphertext = ? WHERE scope = ? AND key = ?', [tampered, 'gmail', 'refresh_token']);
    let threw = false;
    try {
      await store.getSecret('gmail', 'refresh_token');
    } catch {
      threw = true;
    }
    if (threw) {
      pass('getSecret() throws on a tampered ciphertext instead of returning corrupted/wrong plaintext');
    } else {
      fail('getSecret() did not detect the tampered ciphertext');
    }
  });
}

async function noPlaintextInRawRow() {
  await withStore(async (driver, store) => {
    const plaintext = 'never-appears-in-clear-XYZ123';
    await store.putSecret('gmail', 'refresh_token', plaintext);
    const [row] = await driver.query('SELECT ciphertext, iv, auth_tag FROM secrets WHERE scope = ? AND key = ?', ['gmail', 'refresh_token']);
    const rawBytes = Buffer.concat([Buffer.from(row.ciphertext), Buffer.from(row.iv), Buffer.from(row.auth_tag)]);
    if (!rawBytes.includes(Buffer.from(plaintext, 'utf8'))) {
      pass('the plaintext value never appears verbatim in the stored row');
    } else {
      fail('the plaintext value appears verbatim in the stored ciphertext/iv/auth_tag bytes');
    }
  });
}

await roundTrip();
await missingSecretReturnsNull();
await scopeNamespacing();
await upsertOverwritesInPlace();
await tamperedRowFailsDecryption();
await noPlaintextInRawRow();
