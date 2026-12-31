// tests/onboarding-queues.test.ts — Taiga SCOPE Task #690 (Story #681): the Known Strategy / Discovery queue read
// models are derived from resolver + stage truth, ordered by the pool's pickOrder, keyset-paged, and a lane promotion moves the
// whole cohort with no posting UPDATE. Real migrations, throw-away DB, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { QUEUE_KINDS, readQueue } from '../src/onboarding-queues.ts';
import { activateLaneRecipe, laneSpec } from './support/lane-recipe-fixture.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-queues-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const NOW = '2026-10-14T12:00:00.000Z';
const UNKNOWN = 'jobs.unknown.example.org';
try {
  const db = new DbDriver(join(dir, 'q.db'));
  const post = async (host: string, n: number, attempts: number, queuedAt: string) => {
    const url = `https://${host}/job/${n}`;
    const id = (await enrichPosting(db, { origin: 'ats', url, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
    await db.query("UPDATE retrieval_retries SET next_retry_at = ?, provider = ?, attempt_count = ?, first_attempt_at = ? WHERE posting_id = ?",
      [queuedAt, host, attempts, queuedAt, id]);
    return id;
  };
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  const clearHolds = () => db.query('UPDATE postings SET onboarding_hold = NULL');

  const g1 = await post('boards.greenhouse.io', 1, 1, '2026-10-14T01:00:00.000Z'); // known lane, due
  const g2 = await post('boards.greenhouse.io', 2, 1, '2026-10-14T00:30:00.000Z'); // known lane, older
  const u1 = await post(UNKNOWN, 3, 1, '2026-10-14T02:00:00.000Z'); // unknown lane, due
  const u2 = await post(UNKNOWN, 4, 1, '2026-10-14T03:00:00.000Z');
  const n1 = await post('fresh.example.org', 5, 0, '2026-10-14T04:00:00.000Z'); // never attempted: routed at once (Task #705)
  // A posting with no work item and no verification yet (not yet routed) is in no queue: General Intake was removed (Task #786).
  const gId = await post('unrouted.example.org', 6, 0, '2026-10-14T05:00:00.000Z');
  await db.query('DELETE FROM retrieval_retries WHERE posting_id = ?', [gId]);

  await clearHolds(); // post-cutover state: no legacy lane-gate holds
  console.log('\nmembership is derived');
  const retry = await readQueue(db, 'retry', NOW);
  const disc = await readQueue(db, 'discovery', NOW);
  check(JSON.stringify(retry.rows.map((r) => r.postingId)) === JSON.stringify([g2, g1]), 'retry = previously-attempted onboarded-lane postings, oldest first (pickOrder)');
  check(disc.rows.map((r) => r.postingId).sort().join() === [u1, u2, n1].sort().join(), 'discovery = unknown-lane postings, including never-attempted ones (attempt_count 0 is not Intake)');
  check(![...retry.rows, ...disc.rows].some((r) => r.postingId === gId), 'an un-routed posting (no work item yet) is in neither queue');
  check((QUEUE_KINDS as readonly string[]).join() === 'execution,discovery,heavy,retry', 'the four canonical queue kinds are explicit');
  check(retry.rows[0].position === 1 && retry.rows[1].position === 2, 'runnable rows carry a runnable position');
  check(retry.rows[0].strategy?.label.includes('Built-in') === true, 'known row exposes the effective strategy label');
  check(retry.rows[0].company === 'Acme' && retry.rows[0].identity.lane === 'greenhouse-api', 'company and lane identity are canonical');
  const e0 = await post('boards.greenhouse.io', 7, 0, '2026-10-14T06:00:00.000Z');
  const heavyId = await post('boards.greenhouse.io', 8, 3, '2026-10-14T06:30:00.000Z');
  await db.query("UPDATE retrieval_retries SET retry_exhausted = TRUE WHERE posting_id = ?", [heavyId]);
  check((await readQueue(db, 'execution', NOW)).rows.some((r) => r.postingId === e0), 'first-attempt known-strategy work belongs to Execution');
  check((await readQueue(db, 'heavy', NOW)).rows.some((r) => r.postingId === heavyId), 'retry-exhausted expensive discovery work belongs to Heavy Discovery');

  console.log('\nfresh provider 429 is a shared admission wait, not sibling lifecycle');
  await db.query("UPDATE retrieval_retries SET status='throttled', failure_class='rate_limited', reason='http_429', http_status=429, retry_after_seconds=120, last_attempt_at='2026-10-14T11:59:30.000Z', next_retry_at='2026-10-14T12:01:30.000Z' WHERE posting_id = ?", [g1]);
  const rateDelayed = await readQueue(db, 'retry', NOW, { limit: 200 });
  const rateIds = new Set(rateDelayed.rows.map((r) => r.postingId));
  check(rateIds.has(g1) && rateIds.has(g2), 'one fresh 429 gates every posting of that provider into Delayed Retry');
  const rateOther = new Set((await Promise.all(['execution','discovery','heavy'].map((k) => readQueue(db, k as any, NOW, { limit: 200 })))).flatMap((p) => p.rows.map((r) => r.postingId)));
  check(!rateOther.has(g1) && !rateOther.has(g2), 'provider-gated siblings never duplicate into execution/discovery/heavy while waiting');
  await db.query("UPDATE retrieval_retries SET status='pending', failure_class='unavailable', reason='request_failed', http_status=NULL, retry_after_seconds=NULL, last_attempt_at='2026-10-14T00:00:00.000Z', next_retry_at='2026-10-14T01:00:00.000Z' WHERE posting_id = ?", [g1]);
  check((await readQueue(db, 'retry', NOW, { limit: 200 })).rows.some((r) => r.postingId === g2), 'after the provider gate opens normal FIFO/retry routing resumes without sibling mutation');

  console.log('\nDelayed Retry is temporal and exclusive');
  const futureKnown = await post('boards.greenhouse.io', 10, 1, '2026-10-14T13:00:00.000Z');
  const futureUnknown = await post(UNKNOWN, 11, 1, '2026-10-14T13:10:00.000Z');
  const futureHeavy = await post(UNKNOWN, 12, 3, '2026-10-14T13:20:00.000Z');
  await db.query('UPDATE retrieval_retries SET retry_exhausted = TRUE WHERE posting_id = ?', [futureHeavy]);
  await clearHolds();
  const delayed = await readQueue(db, 'retry', NOW, { limit: 200 });
  const delayedIds = new Set(delayed.rows.map((r) => r.postingId));
  check([futureKnown, futureUnknown, futureHeavy].every((id) => delayedIds.has(id)), 'future next-at work waits in Delayed Retry regardless of its eventual destination');
  const otherIds = new Set((await Promise.all(['execution','discovery','heavy'].map((k) => readQueue(db, k as any, NOW, { limit: 200 })))).flatMap((p) => p.rows.map((r) => r.postingId)));
  check([futureKnown, futureUnknown, futureHeavy].every((id) => !otherIds.has(id)), 'a temporally delayed posting appears in no execution/discovery/heavy queue at the same time');
  const afterWake = '2026-10-14T14:00:00.000Z';
  check((await readQueue(db, 'retry', afterWake, { limit: 200 })).rows.some((r) => r.postingId === futureKnown), 'after its timer opens, an attempted known-Adapter posting resumes through the retry worker');
  check((await readQueue(db, 'discovery', afterWake, { limit: 200 })).rows.some((r) => r.postingId === futureUnknown), 'after its timer opens, unknown work returns to Discovery');
  check((await readQueue(db, 'heavy', afterWake, { limit: 200 })).rows.some((r) => r.postingId === futureHeavy), 'after its timer opens, exhausted unknown work returns to Heavy Discovery');

  console.log('\npromotion moves the whole cohort with no posting UPDATE');
  const before = (await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM postings WHERE updated_at > ?", [NOW]))[0].n;
  await activateLaneRecipe(db, laneSpec(UNKNOWN), NOW);
  const retry2 = await readQueue(db, 'retry', NOW);
  const disc2 = await readQueue(db, 'discovery', NOW);
  check(disc2.rows.map((r) => r.postingId).join() === String(n1) && [u1, u2].every((id) => retry2.rows.some((r) => r.postingId === id)), 'both pending postings left discovery and appear in retry (only the unknown fresh lane stays)');
  const after = (await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM postings WHERE updated_at > ?", [NOW]))[0].n;
  check(before === after, 'no posting row was updated by the reclassification');

  console.log('\nkeyset pagination');
  const seen: number[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const p = await readQueue(db, 'retry', NOW, { limit: 1, cursor });
    seen.push(...p.rows.map((r) => r.postingId));
    if (pages === 0) await post('boards.greenhouse.io', 99, 1, '2026-10-14T00:10:00.000Z'); // concurrent intake ahead of the cursor
    cursor = p.nextCursor;
    pages++;
  } while (cursor && pages < 20);
  check(new Set(seen).size === seen.length, 'no duplicates across pages under concurrent intake');
  check([g2, g1].every((id) => seen.includes(id)), 'no gaps for rows that existed when paging started');
  console.log('\nkeyset pagination under concurrent completion');
  const all = (await readQueue(db, 'retry', NOW, { limit: 200 })).rows.map((r) => r.postingId);
  const p1 = await readQueue(db, 'retry', NOW, { limit: 2 });
  const served = p1.rows.map((r) => r.postingId);
  const pending = all.filter((id) => !served.includes(id));
  const gone = [served[0], pending[0], pending[2]]; // one already served, two still ahead of the cursor
  await db.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${gone.map(() => '?').join(',')})`, gone); // retrieval completed
  const rest: number[] = [];
  let c2: string | null = p1.nextCursor;
  let guard = 0;
  while (c2 && guard++ < 50) {
    const p = await readQueue(db, 'retry', NOW, { limit: 2, cursor: c2 });
    rest.push(...p.rows.map((r) => r.postingId));
    c2 = p.nextCursor;
  }
  const expected = pending.filter((id) => !gone.includes(id));
  check(new Set(rest).size === rest.length, 'no duplicates after rows completed between pages');
  check(JSON.stringify(rest) === JSON.stringify(expected), 'rows still valid past the cursor are all returned, in order, with no gaps');
  check(!rest.some((id) => gone.includes(id)), 'completed rows do not reappear');
  console.log('\nfilter and tri-state sort are backend-owned');
  const canon = (await readQueue(db, 'retry', NOW, { limit: 200 })).rows;
  check(canon.length > 1 && (await readQueue(db, 'retry', NOW)).sort === null, 'retry no sort = canonical pickOrder, sort reported null');
  const gl = await readQueue(db, 'retry', NOW, { lane: 'greenhouse-api', limit: 200 });
  check(gl.rows.length > 0 && gl.rows.every((r) => r.identity.lane === 'greenhouse-api') && gl.facets.lanes.includes(UNKNOWN), 'lane filter narrows rows, facets keep every lane');
  const byAsc = await readQueue(db, 'retry', NOW, { sort: 'company', dir: 'asc', limit: 200 });
  const byDesc = await readQueue(db, 'retry', NOW, { sort: 'age', dir: 'desc', limit: 200 });
  check(byDesc.rows.every((r, i, a) => i === 0 || a[i - 1].queuedAt >= r.queuedAt), 'age desc is newest first');
  check(byAsc.rows.length === canon.length && byAsc.rows.every((r) => r.position === canon.find((c) => c.postingId === r.postingId)!.position), 'sorting keeps the canonical pick position');
  const walk: number[] = []; let sc: string | null = null; let g = 0;
  do { const p = await readQueue(db, 'retry', NOW, { sort: 'age', dir: 'desc', limit: 2, cursor: sc }); walk.push(...p.rows.map((r) => r.postingId)); sc = p.nextCursor; } while (sc && g++ < 50);
  check(JSON.stringify(walk) === JSON.stringify(byDesc.rows.map((r) => r.postingId)), 'sorted keyset walk equals the single-page sorted order');
  let badSort = false;
  try { await readQueue(db, 'retry', NOW, { sort: 'bogus' }); } catch { badSort = true; }
  check(badSort, 'an unknown sort key is rejected');
  let threw = false;
  try { await readQueue(db, 'retry', NOW, { cursor: '###' }); } catch { threw = true; }
  check(threw, 'an invalid cursor is rejected');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
