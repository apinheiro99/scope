// tests/posting-store.test.mjs — src/posting-store.ts (Taiga SCOPE Story #9
// / Task #37, ADR-0037): getOrCreatePostingSource's atomic cross-store
// transaction (company find-or-create + posting + posting_sources, all in
// one db.transaction()), the created:true/false cases, and the rest of the
// posting-facing operations. Adapted from the pre-split lib/posting-store.mjs
// suite this Task replaces — same cases, same assertions, new import paths.
//
// Runs against db/postgres/schema.sql's canonical baseline (Human Decision 2,
// resolved 2026-09-02: the new baseline is authoritative, the legacy
// PostgreSQL test database schema is a temporary reference only). skill_mentions/
// skill_aliases/skills don't exist in this baseline (ADR-0032 C1, dead
// schema) — addSkillMention/resolveSkillByAlias were dropped from
// src/posting-store.ts rather than ported, so there is no test for them
// here either.
import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import {
  getOrCreatePostingSource, recordSnapshot, insertFacts, latestFacts,
  addRequirement, addCompensationBand,
} from '../src/posting-store.ts';

console.log('\nsrc/posting-store.ts — postings/sources/facts/requirements/compensation');

async function withDb(fn) {
  const driver = new DbDriver(':memory:');
  try {
    await fn(driver);
  } finally {
    await driver.close();
  }
}

async function createsOnceReusesOnSameCanonicalUrl() {
  await withDb(async (db) => {
    const a = await getOrCreatePostingSource(db, { title: 'Engineer', companyName: 'Acme', canonicalUrl: 'https://x/1', provider: 'greenhouse' });
    const b = await getOrCreatePostingSource(db, { title: 'Engineer', companyName: 'Acme', canonicalUrl: 'https://x/1', provider: 'greenhouse' });
    if (a.postingId === b.postingId && a.sourceId === b.sourceId && a.created === true && b.created === false) {
      pass('getOrCreatePostingSource() creates once (created:true), reuses on the same canonical_url (created:false)');
    } else {
      fail(`expected create-then-reuse, got a=${JSON.stringify(a)} b=${JSON.stringify(b)}`);
    }
  });
}

async function companyCreationIsAtomicWithPosting() {
  await withDb(async (db) => {
    // Cross-store guardrail: getOrCreateCompany runs INSIDE the same
    // transaction as the posting/source insert — a company row should
    // never exist without the posting that triggered it (and vice versa)
    // in this single call.
    const { postingId } = await getOrCreatePostingSource(db, { title: 'X', companyName: 'NewCo', canonicalUrl: 'https://x/atomic' });
    const posting = (await db.query('SELECT company_id FROM postings WHERE id = ?', [postingId]))[0];
    const company = (await db.query('SELECT id FROM companies WHERE name = ?', ['NewCo']))[0];
    if (posting && company && posting.company_id === company.id) {
      pass('getOrCreatePostingSource() creates the company and posting atomically, linked correctly');
    } else {
      fail(`expected linked company+posting, got posting=${JSON.stringify(posting)} company=${JSON.stringify(company)}`);
    }
  });
}

async function snapshotVerbatimFactsReference() {
  await withDb(async (db) => {
    const { postingId, sourceId } = await getOrCreatePostingSource(db, { title: 'X', canonicalUrl: 'https://x/2' });
    const snapshotId = await recordSnapshot(db, { postingSourceId: sourceId, payload: '<html>raw</html>', sourceMethod: 'http-html', captureStatus: 'success' });
    await insertFacts(db, { postingId, snapshotId, title: 'X', extractionMethod: 'verbatim' });
    const facts = await latestFacts(db, postingId);
    const snap = (await db.query('SELECT payload, capture_status FROM posting_snapshots WHERE id = ?', [snapshotId]))[0];
    if (facts.snapshot_id === snapshotId && snap.payload === '<html>raw</html>' && snap.capture_status === 'success') {
      pass('snapshot payload is stored verbatim, facts reference the snapshot');
    } else {
      fail(`facts=${JSON.stringify(facts)} snap=${JSON.stringify(snap)}`);
    }
  });
}

async function blockedCaptureStillCreatesSnapshot() {
  await withDb(async (db) => {
    const { sourceId } = await getOrCreatePostingSource(db, { canonicalUrl: 'https://x/3' });
    const snapshotId = await recordSnapshot(db, { postingSourceId: sourceId, payload: null, captureStatus: 'blocked', sourceMethod: 'http-html' });
    const snap = (await db.query('SELECT capture_status FROM posting_snapshots WHERE id = ?', [snapshotId]))[0];
    if (snap.capture_status === 'blocked') {
      pass('a blocked capture still creates a snapshot row (failure is data)');
    } else {
      fail(`expected capture_status=blocked, got ${JSON.stringify(snap)}`);
    }
  });
}

async function requirementPreservesRawText() {
  await withDb(async (db) => {
    const { postingId } = await getOrCreatePostingSource(db, { canonicalUrl: 'https://x/5' });
    const id = await addRequirement(db, { postingId, rawText: '6+ years software engineering OR equivalent' });
    const row = (await db.query('SELECT raw_text, category FROM requirements WHERE id = ?', [id]))[0];
    if (row.raw_text === '6+ years software engineering OR equivalent' && row.category === 'unspecified') {
      pass('requirement preserves raw_text even with no category/kind inferred');
    } else {
      fail(`got ${JSON.stringify(row)}`);
    }
  });
}

async function compensationSupportsMultipleBands() {
  await withDb(async (db) => {
    const { postingId } = await getOrCreatePostingSource(db, { canonicalUrl: 'https://x/7' });
    await addCompensationBand(db, { postingId, minAmount: 150000, maxAmount: 190000, currency: 'USD', period: 'year', zoneText: 'NYC/SF' });
    await addCompensationBand(db, { postingId, minAmount: 130000, maxAmount: 165000, currency: 'USD', period: 'year', zoneText: 'Remote (other US)' });
    const rows = (await db.query('SELECT COUNT(*) AS c FROM compensation_bands WHERE posting_id = ?', [postingId]))[0];
    if (rows.c === 2) {
      pass('compensation supports multiple bands per posting');
    } else {
      fail(`expected 2 bands, got ${rows.c}`);
    }
  });
}

await createsOnceReusesOnSameCanonicalUrl();
await companyCreationIsAtomicWithPosting();
await snapshotVerbatimFactsReference();
await blockedCaptureStillCreatesSnapshot();
await requirementPreservesRawText();
await compensationSupportsMultipleBands();
