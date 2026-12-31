// tests/staging-seed.test.ts — the invented data of staging: repeatable, scored by the real ranking, and never mixed with real postings.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { ResumeStore } from '../src/resume-match/resume-store.ts';
import { seedStaging } from '../src/staging-seed.ts';
import { createHermeticDb } from './support/hermetic-db.ts';

const TODAY = new Date('2026-12-01T12:00:00Z');
const hermetic = createHermeticDb({ prefix: 'scope-staging-seed-' });
const db = new DbDriver(hermetic.path);
const LOCATION = { city: 'Boston', country: 'United States' };
before(async () => { await new ResumeStore(db).create('Mock resume', '# Robin Example\n\nBackend engineer. Python, PostgreSQL, distributed systems.\n'); });
after(async () => { await db.close(); await hermetic.dispose(); });

const count = async (sql: string) => Number((await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`))[0].n);
const snapshot = async () => ({
  postings: await count('postings'), matched: await count('posting_matches'),
  held: await count('postings WHERE onboarding_hold IS NOT NULL'), queuedForRetrieval: await count('retrieval_retries'), history: await count('scan_history'),
  emails: await count("intake_items WHERE source_kind = 'email'"), applications: await count('applications'), companies: await count('companies'),
});

test('a second run changes nothing', async () => {
  await seedStaging(db, TODAY, LOCATION);
  const first = await snapshot();
  assert.deepEqual(first, { postings: 60, matched: 60, held: 0, queuedForRetrieval: 0, history: 60, emails: 12, applications: 4, companies: 6 });
  await seedStaging(db, TODAY, LOCATION);
  assert.deepEqual(await snapshot(), first);
});

test('reseeding on a later date refreshes existing mock postings and history', async () => {
  const later = new Date('2026-12-28T12:00:00Z');
  const before = await snapshot();
  await seedStaging(db, later, LOCATION);
  assert.deepEqual(await snapshot(), before);
  assert.equal(await count("postings WHERE posted_at >= '2026-12-21'"), 24);
  assert.equal(await count("scan_history WHERE first_seen >= '2026-12-21' AND posted_at >= '2026-12-21'"), 24);
});

test('a database with a posting that is not mock data is refused', async () => {
  await enrichPosting(db, {
    origin: 'ats', url: 'https://boards.greenhouse.io/acme/jobs/1', provider: 'greenhouse-api', company: 'Acme', title: 'Engineer',
    snapshot: { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' },
  });
  await assert.rejects(seedStaging(db, TODAY, LOCATION), /not mock data/);
});
