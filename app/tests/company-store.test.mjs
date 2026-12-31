// tests/company-store.test.mjs — src/company-store.ts (Taiga SCOPE Story #9
// / Task #37, ADR-0037): getOrCreateCompany over the real DbDriver/migration
// stack, the "already exists" (created:false-equivalent — id reused) and
// "does not exist" (new row) cases, and the blank-name no-op case.
import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
// db/postgres/schema.sql's canonical baseline (Human Decision 2, resolved
// 2026-09-02) — companies is identical shape to the legacy schema either way.
import { getOrCreateCompany } from '../src/company-store.ts';

console.log('\nsrc/company-store.ts — getOrCreateCompany over the real companies schema');

async function withDb(fn) {
  const driver = new DbDriver(':memory:');
  try {
    await fn(driver);
  } finally {
    await driver.close();
  }
}

async function createsOnce() {
  await withDb(async (db) => {
    const id = await getOrCreateCompany(db, 'Acme Corp');
    const rows = await db.query('SELECT COUNT(*) AS c FROM companies WHERE name = ?', ['Acme Corp']);
    if (typeof id === 'number' && rows[0].c === 1) {
      pass('getOrCreateCompany() inserts a new company row and returns its id');
    } else {
      fail(`expected a numeric id and one row, got id=${id} count=${rows[0].c}`);
    }
  });
}

async function reusesExisting() {
  await withDb(async (db) => {
    const a = await getOrCreateCompany(db, 'Acme Corp');
    const b = await getOrCreateCompany(db, 'Acme Corp');
    const rows = await db.query('SELECT COUNT(*) AS c FROM companies WHERE name = ?', ['Acme Corp']);
    if (a === b && rows[0].c === 1) {
      pass('getOrCreateCompany() reuses the same row on a repeat call with the same name');
    } else {
      fail(`expected same id and one row, got a=${a} b=${b} count=${rows[0].c}`);
    }
  });
}

async function blankNameIsNoOp() {
  await withDb(async (db) => {
    const id = await getOrCreateCompany(db, '   ');
    const rows = await db.query('SELECT COUNT(*) AS c FROM companies');
    if (id === null && rows[0].c === 0) {
      pass('getOrCreateCompany() returns null and creates nothing for a blank name');
    } else {
      fail(`expected null and zero rows, got id=${id} count=${rows[0].c}`);
    }
  });
}

await createsOnce();
await reusesExisting();
await blankNameIsNoOp();
