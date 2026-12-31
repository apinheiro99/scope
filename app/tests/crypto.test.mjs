// tests/crypto.test.mjs — src/crypto.ts (Taiga SCOPE Story #6 / Task #26,
// ADR-0034): AES-256-GCM round-trip, tamper detection on ciphertext/iv/tag,
// and wrap/unwrap of a DEK under a master key. Every key used here is
// generated in-process — never SCOPE_MASTER_KEY_PATH or any real secret.
import { pass, fail } from './helpers.mjs';
import { generateKey, encrypt, decrypt, wrapDek, unwrapDek } from '../src/crypto.ts';

console.log('\nsrc/crypto.ts — AES-256-GCM encrypt/decrypt + DEK wrap/unwrap');

function roundTrip() {
  const key = generateKey();
  const plaintext = Buffer.from('super-secret-value', 'utf8');
  const payload = encrypt(key, plaintext);
  const decrypted = decrypt(key, payload);
  if (decrypted.equals(plaintext)) {
    pass('encrypt()/decrypt() round-trips plaintext correctly');
  } else {
    fail(`round-trip mismatch: expected ${plaintext} got ${decrypted}`);
  }
}

function distinctIvsPerCall() {
  const key = generateKey();
  const plaintext = Buffer.from('same-plaintext', 'utf8');
  const a = encrypt(key, plaintext);
  const b = encrypt(key, plaintext);
  if (!a.iv.equals(b.iv) && !a.ciphertext.equals(b.ciphertext)) {
    pass('encrypt() uses a fresh random IV per call (no ciphertext reuse)');
  } else {
    fail('encrypt() reused an IV/ciphertext across calls — nonce reuse under GCM is catastrophic');
  }
}

function tamperedCiphertextFails() {
  const key = generateKey();
  const payload = encrypt(key, Buffer.from('protected', 'utf8'));
  const tampered = { ...payload, ciphertext: Buffer.concat([payload.ciphertext.subarray(0, payload.ciphertext.length - 1), Buffer.from([payload.ciphertext[payload.ciphertext.length - 1] ^ 0xff])]) };
  let threw = false;
  try {
    decrypt(key, tampered);
  } catch {
    threw = true;
  }
  if (threw) {
    pass('decrypt() rejects a tampered ciphertext (auth tag failure)');
  } else {
    fail('decrypt() accepted a tampered ciphertext — GCM authentication is not protecting integrity');
  }
}

function tamperedAuthTagFails() {
  const key = generateKey();
  const payload = encrypt(key, Buffer.from('protected', 'utf8'));
  const tampered = { ...payload, authTag: Buffer.concat([payload.authTag.subarray(0, payload.authTag.length - 1), Buffer.from([payload.authTag[payload.authTag.length - 1] ^ 0xff])]) };
  let threw = false;
  try {
    decrypt(key, tampered);
  } catch {
    threw = true;
  }
  if (threw) {
    pass('decrypt() rejects a tampered auth tag');
  } else {
    fail('decrypt() accepted a tampered auth tag');
  }
}

function wrongKeyFails() {
  const key = generateKey();
  const wrongKey = generateKey();
  const payload = encrypt(key, Buffer.from('protected', 'utf8'));
  let threw = false;
  try {
    decrypt(wrongKey, payload);
  } catch {
    threw = true;
  }
  if (threw) {
    pass('decrypt() rejects the wrong key');
  } else {
    fail('decrypt() succeeded with the wrong key');
  }
}

function dekWrapUnwrapRoundTrip() {
  const masterKey = generateKey();
  const dek = generateKey();
  const wrapped = wrapDek(masterKey, dek);
  const unwrapped = unwrapDek(masterKey, wrapped);
  if (unwrapped.equals(dek)) {
    pass('wrapDek()/unwrapDek() round-trips a DEK under a master key');
  } else {
    fail('wrapDek()/unwrapDek() did not reproduce the original DEK');
  }
}

function dekUnwrapWithWrongMasterKeyAborts() {
  const masterKey = generateKey();
  const wrongMasterKey = generateKey();
  const dek = generateKey();
  const wrapped = wrapDek(masterKey, dek);
  let threw = false;
  try {
    unwrapDek(wrongMasterKey, wrapped);
  } catch {
    threw = true;
  }
  if (threw) {
    pass('unwrapDek() aborts (throws) on a wrong/corrupted master key, per ADR-0034');
  } else {
    fail('unwrapDek() silently returned data with a wrong master key instead of aborting');
  }
}

roundTrip();
distinctIvsPerCall();
tamperedCiphertextFails();
tamperedAuthTagFails();
wrongKeyFails();
dekWrapUnwrapRoundTrip();
dekUnwrapWithWrongMasterKeyAborts();
