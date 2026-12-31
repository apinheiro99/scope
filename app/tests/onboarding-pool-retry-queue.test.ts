import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { activateLaneRecipe, laneSpec } from './support/lane-recipe-fixture.ts';
import { hostConcurrencyCeiling } from '../src/onboarding-host-slots.ts';
import { runPoolPass } from '../src/onboarding-pool.ts';
import { setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-pool-retry-'));
const T0 = '2026-12-01T20:00:00.000Z';
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };

try {
  const db = new DbDriver(join(dir, 'retry.db'));
  const lane = 'retry.example.org';
  await activateLaneRecipe(db, laneSpec(lane), T0);
  await setOnboardingWorkerMaxima(db, { execution: 2, discovery: 2, heavy: 3, retry: 4 }, T0);

  const make = async (n: number) => {
    const id = (await enrichPosting(db, {
      origin: 'ats', url: `https://${lane}/job/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap,
    })).postingId!;
    await db.query("UPDATE retrieval_retries SET provider=?, next_retry_at='2026-12-01T19:00:00.000Z' WHERE posting_id=?", [lane, id]);
    return id;
  };

  const fresh = await make(1);
  const retried = await make(2);
  const heavy = await make(3);
  await db.query(
    "UPDATE retrieval_retries SET attempt_count=2, status='pending', failure_class='blocked', reason='bot_wall' WHERE posting_id=?",
    [retried],
  );
  await db.query(
    "UPDATE retrieval_retries SET attempt_count=4, status='pending', failure_class='blocked', reason='bot_wall', retry_exhausted=TRUE WHERE posting_id=?",
    [heavy],
  );

  const calls: Array<{ mode?: string; capacityLimit?: number; postingIds: number[] }> = [];
  const deps = {
    db,
    now: () => new Date(T0),
    log: () => undefined,
    execute: async (r: { mode?: string; capacityLimit?: number; postingIds: number[] }) => {
      calls.push(r);
      await db.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds);
      return { attempted: r.postingIds.length, verified: r.postingIds.length };
    },
  } as never;

  const passResult = await runPoolPass(deps, { workerPrefix: 'retryq' });
  const freshCalls = calls.filter((c) => c.postingIds.includes(fresh));
  const retryCalls = calls.filter((c) => c.postingIds.includes(retried));
  const heavyCalls = calls.filter((c) => c.postingIds.includes(heavy));

  check(freshCalls.length === 1 && freshCalls[0].mode === 'execution', 'attempt_count=0 known-strategy posting is owned only by Execution');
  check(retryCalls.length === 1 && retryCalls[0].mode === 'retry', 'attempt_count>0 known-strategy posting is owned only by Delayed Retry');
  check(retryCalls[0].capacityLimit === hostConcurrencyCeiling('site.example.org'), 'Retry is bounded by the ceiling of its host');
  check(heavyCalls.length === 1 && heavyCalls[0].mode === 'heavy', 'retry_exhausted posting is owned only by Heavy Retrieval');
  check(heavyCalls[0].capacityLimit === hostConcurrencyCeiling('site.example.org'), 'Heavy Retrieval is bounded by the ceiling of its host');
  check(calls.filter((c) => c.postingIds.includes(fresh) || c.postingIds.includes(retried) || c.postingIds.includes(heavy)).length === 3, 'no posting is duplicated across Execution, Retry and Heavy Retrieval');
  check(passResult.lanes.some((r) => r.detail === `retry:${retried}`), 'pool result exposes retry item execution without disguising it as Discovery');
  check(passResult.lanes.some((r) => r.detail === `heavy:${heavy}`), 'pool result exposes Heavy Retrieval execution as its own queue item');

  const futureHeavy = await make(4);
  await db.query("UPDATE retrieval_retries SET attempt_count=4, status='pending', failure_class='blocked', reason='bot_wall', retry_exhausted=TRUE, next_retry_at=? WHERE posting_id=?", [new Date(Date.parse(T0)+60_000).toISOString(), futureHeavy]);
  calls.length = 0;
  await runPoolPass(deps, { workerPrefix: 'future-heavy' });
  check(!calls.some((c) => c.postingIds.includes(futureHeavy)), 'a future Heavy item is not dequeued before its posting-owned next-at');


  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
