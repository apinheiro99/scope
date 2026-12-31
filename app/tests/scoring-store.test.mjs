// tests/scoring-store.test.mjs — src/scoring-store.ts (Taiga SCOPE Story #9
// / Task #37, ADR-0037): scoring_runs is append-only history; latestScore
// returns the most recent run per (posting_id, profile_id).
import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
// db/postgres/schema.sql's canonical baseline (Human Decision 2, resolved
// 2026-09-02) — scoring_runs is identical shape to the legacy schema either way.
import { getOrCreatePostingSource } from '../src/posting-store.ts';
import { recordScoringRun, latestScore } from '../src/scoring-store.ts';

console.log('\nsrc/scoring-store.ts — recordScoringRun/latestScore append-only history');

async function withDb(fn) {
  const driver = new DbDriver(':memory:');
  try {
    await fn(driver);
  } finally {
    await driver.close();
  }
}

async function historyIsAppendOnly() {
  await withDb(async (db) => {
    const { postingId } = await getOrCreatePostingSource(db, { canonicalUrl: 'https://x/8' });
    await recordScoringRun(db, { postingId, profileId: 'profile-senior-backend', score: 3.2, classification: 'STRETCH' });
    await recordScoringRun(db, { postingId, profileId: 'profile-senior-backend', score: 4.1, classification: 'GOOD_FIT' });
    const latest = await latestScore(db, postingId, 'profile-senior-backend');
    const runs = (await db.query('SELECT COUNT(*) AS c FROM scoring_runs WHERE posting_id = ?', [postingId]))[0];
    if (latest.score === 4.1 && runs.c === 2) {
      pass('scoring history is append-only; latestScore returns the most recent run per profile');
    } else {
      fail(`expected latest.score=4.1 and 2 runs, got latest=${JSON.stringify(latest)} runs=${runs.c}`);
    }
  });
}

await historyIsAppendOnly();
