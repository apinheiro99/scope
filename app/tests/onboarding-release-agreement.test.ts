// tests/onboarding-release-agreement.test.ts — Taiga SCOPE Task #683 (Story #680): isReleased/stageOf are fed by ONE adapter from
// canonical records, and ELIGIBLE_SQL (the set-based form every Pipeline/ranking/counter reader uses) agrees with isReleased.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { ELIGIBLE_SQL } from '../src/onboarding-eligibility-store.ts';
import { releasedIds, stagesOf } from '../src/onboarding-release-adapter.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-release-agreement-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const NOW = '2026-10-14T12:00:00.000Z';
try {
  const db = new DbDriver(join(dir, 'r.db'));
  const mk = async (n: number) => (await enrichPosting(db, { origin: 'ats', url: `https://r${n}.example.org/job/${n}`, provider: 'x', company: `Acme${n}`, title: `Role ${n}`, snapshot: snap })).postingId!;
  const verify = (id: number) => db.query("INSERT INTO liveness_events (posting_id, result, code, checked_at) VALUES (?, 'active', 'retrieval_verified', ?)", [id, NOW]);
  const noRetry = (id: number) => db.query('DELETE FROM retrieval_retries WHERE posting_id = ?', [id]);
  const ids: Record<string, number> = {};
  for (const [i, k] of ['clean', 'unverified', 'held', 'openRetry', 'expiredLive', 'mismatch', 'contentHold', 'revalidated'].entries()) ids[k] = await mk(i + 1);

  await verify(ids.clean); await noRetry(ids.clean);
  await noRetry(ids.unverified);
  await verify(ids.held); await noRetry(ids.held); await db.query("UPDATE postings SET onboarding_hold = 'provider_not_proven' WHERE id = ?", [ids.held]);
  await verify(ids.openRetry); // retry still open
  await verify(ids.expiredLive); await noRetry(ids.expiredLive);
  await db.query("INSERT INTO job_liveness (posting_id, result, checked_at) VALUES (?, 'expired', ?)", [ids.expiredLive, NOW]);
  await db.query("UPDATE retrieval_retries SET status = 'mismatch', next_retry_at = NULL WHERE posting_id = ?", [ids.mismatch]);
  await verify(ids.contentHold); await noRetry(ids.contentHold); await db.query("UPDATE postings SET onboarding_hold = 'description_insufficient' WHERE id = ?", [ids.contentHold]);
  await db.query("INSERT INTO liveness_events (posting_id, result, code, checked_at) VALUES (?, 'active', 'revalidation_live', ?)", [ids.revalidated, NOW]); await noRetry(ids.revalidated);

  await db.query("UPDATE postings SET onboarding_hold = NULL WHERE id IN (" + [ids.clean, ids.unverified, ids.openRetry, ids.expiredLive, ids.mismatch, ids.revalidated].join(',') + ')');
  const all = Object.values(ids).sort((a, b) => a - b);
  const viaSql = (await db.query<{ id: number }>(`SELECT p.id FROM postings p WHERE ${ELIGIBLE_SQL} ORDER BY p.id`)).map((r) => r.id);
  const viaPredicate = await releasedIds(db, all);
  check(JSON.stringify(viaSql) === JSON.stringify(viaPredicate), 'ELIGIBLE_SQL (every Pipeline/ranking/queue reader) and isReleased via the canonical adapter select exactly the same postings');
  check(JSON.stringify(viaPredicate) === JSON.stringify([ids.clean, ids.revalidated].sort((a, b) => a - b)), 'only verified, retry-free, unheld, non-expired postings are released');
  for (const k of ['unverified', 'held', 'openRetry', 'expiredLive', 'mismatch', 'contentHold']) check(!viaPredicate.includes(ids[k]), `${k} is not released`);

  const st = await stagesOf(db, all, NOW);
  check(st.get(ids.clean) === 'V7' && st.get(ids.revalidated) === 'V7', 'released postings are stage V7');
  check(st.get(ids.held) === 'V1' && st.get(ids.contentHold) === 'V5' && st.get(ids.mismatch) === 'V6', 'held = V1 waiting, content hold = V5, mismatch = V6');
  check(st.get(ids.unverified) === 'V0', 'a posting with no retry and no verification is V0 (entered), not released');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
