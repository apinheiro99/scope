// Specialized worker read-model contract (ADR-0093 / STD-0006): workers expose worker truth only;
// queue/backlog truth belongs to onboarding-queues.ts.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { claimLane } from '../src/onboarding-claims.ts';
import { getPoolWorkers } from '../src/onboarding-pool-workers.ts';
import { setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-workers-specialized-'));
const NOW = '2026-10-14T12:00:00.000Z';
const CLAIMED = '2026-10-14T11:50:00.000Z';
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };

try {
  const db = new DbDriver(join(dir, 'w.db'));
  const post = async (host: string, n: number, attempts: number, exhausted = false) => {
    const id = (await enrichPosting(db, { origin: 'ats', url: `https://${host}/job/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
    await db.query("UPDATE retrieval_retries SET next_retry_at=?, provider=?, attempt_count=?, retry_exhausted=? WHERE posting_id=?",
      ['2026-10-14T00:00:00.000Z', host, attempts, exhausted, id]);
    await db.query('UPDATE postings SET onboarding_hold=NULL WHERE id=?', [id]);
    return id;
  };

  await setOnboardingWorkerMaxima(db, { execution: 2, discovery: 3, heavy: 1, retry: 2 }, NOW);
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  const executionId = await post('boards.greenhouse.io', 1, 0);
  const retryId = await post('boards.greenhouse.io', 2, 2);
  const heavyId = await post('boards.greenhouse.io', 3, 4, true);
  const discoveryId = await post('jobs.lever.co', 4, 0);

  await claimLane(db, `posting:${executionId}`, 'pool-execution-w1', CLAIMED, 3600);
  await claimLane(db, `retry:${retryId}`, 'pool-retry-w1', CLAIMED, 3600);
  await claimLane(db, `heavy:${heavyId}`, 'pool-heavy-w1', CLAIMED, 3600);
  await claimLane(db, 'lever-api', 'pool-discovery-w1', CLAIMED, 3600);
  await db.query("UPDATE retrieval_retries SET lease_owner='pool-execution-w1', lease_expires_at=?, current_method='http', current_method_at=? WHERE posting_id=?", ['2026-10-14T12:05:00.000Z', NOW, executionId]);

  const run = await db.query<{ id: number }>(
    "INSERT INTO lane_discovery_runs(provider,status,phase,rung_index,ladder,created_at,updated_at) VALUES('lever-api','running','ladder',1,'[1,3,10]',?,?) RETURNING id", [CLAIMED, NOW]);
  await db.query("INSERT INTO lane_discovery_run_steps(run_id,seq,phase,rung_size,posting_ids,status,planned_at) VALUES(?,1,'ladder',3,?,'planned',?)", [run[0].id, JSON.stringify([discoveryId]), CLAIMED]);

  const w = await getPoolWorkers(db, NOW);
  console.log('\nfour specialized worker classes');
  check(w.maxima.execution === 2 && w.maxima.discovery === 3 && w.maxima.heavy === 1 && w.maxima.retry === 2, 'configured maxima are independent per class');
  check(w.execution.length === 1 && w.discovery.length === 1 && w.heavy.length === 1 && w.retry.length === 1, 'one live claim appears in exactly its specialized class');
  check(w.execution[0].slot === 1 && w.discovery[0].slot === 1 && w.heavy[0].slot === 1 && w.retry[0].slot === 1, 'worker view preserves the canonical logical slot instead of deriving identity from array position');
  check(w.slots.execution.length === 2 && w.slots.discovery.length === 3 && w.slots.heavy.length === 1 && w.slots.retry.length === 2, 'backend materializes every stable slot from configured maxima');
  check(w.slots.execution[0].state === 'running' && w.slots.execution[1].state === 'idle', 'Execution slot state is backend-owned');
  check(w.slots.discovery[0].state === 'running' && w.slots.discovery[1].state === 'idle' && w.slots.discovery[2].state === 'idle', 'Discovery slot state is backend-owned');
  check(w.slots.heavy[0].state === 'starting' && w.slots.retry[0].state === 'starting' && w.slots.retry[1].state === 'idle', 'claim-without-method is Starting and unclaimed capacity is Idle in the backend read model');
  check(w.classes.execution.active === 1 && w.classes.execution.free === 1, 'Execution capacity reconciles independently');
  check(w.classes.discovery.active === 1 && w.classes.discovery.free === 2, 'Discovery capacity reconciles independently');
  check(w.classes.heavy.active === 1 && w.classes.heavy.free === 0, 'Heavy capacity reconciles independently');
  check(w.classes.retry.active === 1 && w.classes.retry.free === 1, 'Retry capacity reconciles independently');

  console.log('\nworker semantics');
  const ex = w.execution[0];
  check(ex.currentPostingId === executionId && ex.lane === 'greenhouse-api' && ex.method === 'http', 'Execution worker owns one posting and exposes persisted live method');
  check(ex.progress === null && ex.lease?.owner === 'pool-execution-w1', 'Execution invents no percentage and exposes its fenced lease');
  const re = w.retry[0];
  check(re.currentPostingId === retryId && re.workerClass === 'retry' && re.lane === 'greenhouse-api', 'Retry worker owns only due retry work');
  const he = w.heavy[0];
  check(he.currentPostingId === heavyId && he.workerClass === 'heavy', 'Heavy Retrieval is a first-class worker group');
  const di = w.discovery[0];
  check(di.lane === 'lever-api' && di.step.rung === 2 && di.step.rungs === 3 && di.progress?.percent === 33, 'Discovery exposes real ladder progress only from its canonical denominator');

  console.log('\nno duplicate queue truth');
  check(!('pool' in w) && !('waitingExecution' in w) && !('waitingDiscovery' in w), 'worker view contains capacity/workers only; backlog belongs to the queue owner');

  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
