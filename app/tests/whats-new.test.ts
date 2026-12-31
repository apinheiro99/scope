// tests/whats-new.test.ts — "fresh matches" come from the scan history in PostgreSQL, with the posting's own date.
import { pass, fail } from './helpers.mjs';
import { createHermeticDb } from './support/hermetic-db.ts';
import { DbDriver } from '../src/db/driver.ts';
import { readWhatsNew } from '../src/discovery/whats-new.ts';
import { ResumeStore } from '../src/resume-match/resume-store.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const hermetic = createHermeticDb({ prefix: 'scope-whats-new-' });
const now = Date.parse('2026-12-27T12:00:00Z');
try {
  const db = new DbDriver(hermetic.path);
  const at = '2026-12-27T00:00:00Z';
  let lastId = 0;
  /** A history row and its released posting; a percent means the active resume already has a match for it. */
  const add = async (url: string, firstSeen: string, company: string, postedAt: string, percent: number | null = 70) => {
    const id = ++lastId;
    await db.exec('INSERT INTO scan_history(url,first_seen,portal,title,company,status,location,fingerprint,posted_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [url, firstSeen, 'ashby-full', 'Role', company, 'added', 'Remote', '', postedAt]);
    await db.exec('INSERT INTO postings (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)', [id, 'Role', at, at]);
    await db.exec("INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (?, 'test', ?, ?, ?)", [id, url, at, at]);
    await db.exec("INSERT INTO liveness_events (posting_id, result, code, checked_at) VALUES (?, 'active', 'retrieval_verified', ?)", [id, at]);
    if (percent !== null) await db.exec("INSERT INTO posting_matches (posting_id, resume_version_id, scoring_version, facts_id, status, percent, explanation, scored_at) VALUES (?, ?, 'v', 1, 'scored', ?, '{}', ?)",
      [id, versionId, percent, at]);
  };
  const { versionId } = await new ResumeStore(db).create('Main', '# one');
  await add('https://jobs.example.org/1', '2026-12-27T00:00:00Z', 'Acme', '2026-12-20', 81);
  await add('https://jobs.example.org/2', '2026-12-26T00:00:00Z', 'Beta', '');
  await add('https://jobs.example.org/3', '2026-10-01T00:00:00Z', 'Gama', '2026-09-30');
  await add('https://jobs.example.org/4', '2026-12-27T00:00:00Z', 'Seen Co', '2026-12-27');
  await add('https://jobs.example.org/5', '2026-12-27T00:00:00Z', 'Dead', '2026-12-27');
  await add('https://jobs.example.org/6', '2026-12-27T00:00:00Z', 'Old Posting', '2026-10-15');
  await add('https://jobs.example.org/7', '2026-12-27T00:00:00Z', 'Not Scored', '2026-12-27', null);
  await db.exec("INSERT INTO posting_tombstones(posting_id,canonical_url,certainty,basis,reached_at,deleted_at) VALUES(5,'https://jobs.example.org/5',100,'manual','2026-12-27','2026-12-27')");

  const { offers, count } = await readWhatsNew(db, 7, ['seen co'], now);
  check(count === 2 && offers.map((o) => o.company).join() === 'Beta,Acme',
    'only jobs posted (or, without a posting date, found) in the last week and already matched, newest first, without evaluated companies or deleted postings');
  check(offers.map((o) => o.matchPercent).join() === '70,81', 'each offer has its match percent');
  check(offers[1].postedAt === '2026-12-20', 'the date shown is when the job was posted, not when it was found');
  check(offers[0].postedAt === '' && offers[0].postedHint === 'found 2026-12-26', 'without a posting date it says when it was found');
  check(offers[0].ats === 'ashby', 'the portal suffix is dropped');
} finally {
  await hermetic.dispose();
}
