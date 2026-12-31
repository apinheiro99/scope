// tests/onboarding-pool.test.ts — Taiga SCOPE Task #666: bounded pool claims, stale takeover, maintenance lanes.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { runPoolPass } from '../src/onboarding-pool.ts';
import { claimLane, listClaims, readClaimPolicy, releaseLane } from '../src/onboarding-claims.ts';
import { getPoolView } from '../src/onboarding-pool-view.ts';
import { MAINTENANCE_LANES, maintenanceDue } from '../src/onboarding-maintenance.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-pool-'));
try {
  const db = new DbDriver(join(dir, 'p.db'));
  const T0 = '2026-10-14T12:00:00.000Z';

  check((await readClaimPolicy(db)).claimTtlSeconds === 1800, 'claim TTL has the canonical default of 1800 seconds');

  console.log('\nclaim: atomic, one worker per lane, stale claim is taken over');
  check(await claimLane(db, 'lane.a', 'w1', T0, 60) === true, 'first claim wins');
  check(await claimLane(db, 'lane.a', 'w2', T0, 60) === false, 'a second worker cannot claim the same lane');
  check(await claimLane(db, 'lane.b', 'w2', T0, 60) === true, 'another lane is independent');
  check(await claimLane(db, 'lane.a', 'w3', '2026-10-14T12:02:00.000Z', 60) === true, 'an expired claim is taken over');
  await releaseLane(db, 'lane.a', 'w1');
  check((await listClaims(db, '2026-10-14T12:02:30.000Z')).some((c) => c.provider === 'lane.a' && c.workerId === 'w3'), 'releasing as a non-owner does not drop the new owner claim');
  await releaseLane(db, 'lane.a', 'w3');
  await releaseLane(db, 'lane.b', 'w2');
  check((await listClaims(db, T0)).length === 0, 'released claims are gone');

  console.log('\nmaintenance lanes run on their interval through the pool');
  const ran: string[] = [];
  const deps = { db, now: () => new Date(T0) } as never;
  const maintenance = {
    'maintenance:expired-recheck': async () => { ran.push('recheck'); return { ok: true }; },
    'maintenance:revalidation': async () => { ran.push('reval'); return { ok: true }; },
  };
  const first = await runPoolPass(deps, { maintenance, workerPrefix: 't' });
  check(ran.length === 2 && first.lanes.every((l) => l.disposition === 'stepped'), 'both maintenance lanes ran once when due');
  const second = await runPoolPass(deps, { maintenance, workerPrefix: 't' });
  check(ran.length === 2 && second.lanes.every((l) => l.disposition === 'not_due'), 'not due again inside the interval');
  const view = await getPoolView(db, T0);
  check(Object.keys(view.classes).length === 4 && view.maintenance.length === Object.keys(MAINTENANCE_LANES).length && view.maintenance.filter((m) => m.lastRunAt !== null).length === 2, 'pool view exposes four worker classes plus maintenance ticks; the two maintenance lanes that ran show a last run');

  console.log('\nrevalidation maintenance follows posting-owned due times, not the 72h lane tick');
  const src = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
  const { postingId } = await (await import('../src/posting-enrichment.ts')).enrichPosting(db, { origin: 'ats', url: 'https://reval.example/jobs/1', provider: 'x', company: 'Acme', title: 'Revalidate me', snapshot: src });
  await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [postingId!]);
  await db.exec('UPDATE postings SET onboarding_hold = NULL WHERE id = ?', [postingId!]);
  await db.exec("INSERT INTO posting_revalidation(posting_id,next_liveness_check,last_liveness_check,check_count,expiry_reads,last_outcome,last_reason,updated_at) VALUES(?,?,NULL,0,0,NULL,NULL,?)", [postingId!, '2026-10-14T11:59:00.000Z', T0]);
  const revalDue = await maintenanceDue(db, 'maintenance:revalidation', T0);
  check(revalDue.due && revalDue.nextDueAt === '2026-10-14T11:59:00.000Z', 'a due posting makes revalidation maintenance immediately due even though its last lane tick was just recorded');
  await db.exec("UPDATE posting_revalidation SET next_liveness_check = '2026-10-17T12:00:00.000Z' WHERE posting_id = ?", [postingId!]);
  const revalFuture = await maintenanceDue(db, 'maintenance:revalidation', T0);
  check(!revalFuture.due && revalFuture.nextDueAt === '2026-10-17T12:00:00.000Z', 'when no posting is due the pool exposes the earliest posting-owned revalidation time');

  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
