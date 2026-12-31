// tests/expired-recheck-runtime-control.test.ts — Taiga SCOPE Story #749 / Task #760 (ADR-0075, shape unit): the Expired recheck lane on the shared
// runtime control. Drives the real runExpiredRecheckCycle with a stub retriever against throw-away DBs (no network): after a Stop/lock no NEW
// unit is taken and the unit in hand finishes, the lease and in-flight accounting stay truthful, a finished run reports stopped, and safe resume.
// Eligibility and recheck rules are not under test (and not changed).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { runExpiredRecheckCycle } from '../src/expired-recheck.ts';
import { createAdmissionGate } from '../src/retrieval-retry-run.ts';
import { registerRetry } from '../src/retrieval-retry-store.ts';
import { createUnitRuntimeControl, getModule, setDesired } from '../src/runtime-control/index.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-expired-rc-'));
const HOST = 'scan';
const MOD = 'expired-recheck';

try {
  const file = join(dir, 'a.db');
  const db = new DbDriver(file);
  let fence = false;
  const rc = createUnitRuntimeControl({ moduleKey: MOD, hostModuleKey: HOST, dbPath: file, db, fenceActive: () => fence, heartbeatMs: 60_000 });

  console.log('\nregistration and admission');
  await db.exec("UPDATE runtime_modules SET desired = 'on' WHERE module_key = ?", [HOST]); // seeded off since the retrieval-retry host was retired
  await rc.start();
  let m = await getModule(db, MOD);
  check(m?.shape === 'unit' && m.hostModuleKey === HOST && m.desired === 'on', 'the lane registers as a unit module hosted by a scheduler module (idempotent)');
  await rc.start();
  check((await db.query('SELECT 1 FROM runtime_modules WHERE module_key = ?', [MOD])).length === 1, 'a second start does not duplicate the module');
  check(m?.reportedOperational !== null && m?.resources.some((r) => r.kind === 'timer'), 'a live worker reports a state and owns only its heartbeat timer');
  check(await rc.admitted(), 'desired on + host on: admitted');
  await setDesired(db, HOST, 'off', 'operator');
  m = await getModule(db, MOD);
  check(!(await rc.admitted()) && m?.admissionReasons.includes('host_locked'), 'the host locked: the lane reads locked (host_locked)');
  await setDesired(db, HOST, 'on', 'operator');

  console.log('\nafter a Stop no NEW unit; the unit in hand finishes');
  const snapshot = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
  const ids: number[] = [];
  for (let n = 1; n <= 4; n++) {
    const r = await enrichPosting(db, { origin: 'ats', url: `https://expired.example.com/jobs/${n}`, provider: 'greenhouse-api', company: 'Acme', title: `Role ${n}`, snapshot });
    await registerRetry(db, { postingId: r.postingId!, provider: 'expired.example.com', failureClass: 'not_fetched', now: new Date(Date.now() - 48 * 3_600_000).toISOString() });
    await db.exec("UPDATE retrieval_retries SET status = 'expired', next_retry_at = NULL, reason = 'expired_text', http_status = 200, attempt_count = 1, recheck_count = 0, failure_class = 'listing_or_expired', updated_at = ? WHERE posting_id = ?", [new Date(Date.now() - 48 * 3_600_000).toISOString(), r.postingId]);
    await db.exec("UPDATE postings SET queue_state = 'expired' WHERE id = ?", [r.postingId]);
    ids.push(r.postingId!);
  }
  const cands = await (await import('../src/expired-recheck.ts')).listRecheckCandidates(db, { now: new Date().toISOString(), intervalHours: 1 });
  check(true, `(setup) ${ids.length} postings created, ${cands.length} recheck candidates`);
  const gateLog: string[] = [];
  const gate = createAdmissionGate(() => rc.admitted(), () => gateLog.push('closed'), 0);
  const started: number[] = [];
  const finished: number[] = [];
  let inFlightDuring: number | null = null;
  let tokenOpen = 0;
  const deps = {
    db, now: () => new Date(), log: (l: string, e: string, m?: unknown) => { if (l === 'ERROR') console.log('   LOG', l, e, JSON.stringify(m)); }, shouldStop: () => gate(),
    beginUnit: async (id: number) => { const t = await rc.beginUnit(String(id)); tokenOpen++; return async () => { await rc.endUnit(t); tokenOpen--; }; },
    retrieve: async (req: { posting: { postingId: number; url: string } }) => {
      started.push(req.posting.postingId);
      if (started.length === 1) {
        inFlightDuring = rc.client.inFlight;
        await setDesired(db, MOD, 'off', 'operator'); // Stop arrives while the first unit is in hand
      }
      await new Promise((r) => setTimeout(r, 20));
      finished.push(req.posting.postingId);
      return { accepted: false, outcome: 'inconclusive', reason: 'unverifiable', stage: 'http', retrievalUrl: req.posting.url, attempts: [] } as never;
    },
  };
  const summary = await runExpiredRecheckCycle(deps as never);
  check(cands.length >= 2, `(precondition) several units were due (${cands.length})`);
  check(started.length === 1 && finished.length === 1, `the unit in hand finished and no new unit was taken after the Stop (started ${started.length}, finished ${finished.length})`);
  check(inFlightDuring === 1 && rc.client.inFlight === 0 && tokenOpen === 0, 'in-flight was exactly 1 during the unit and 0 afterwards (accounting released on settle)');
  check(gateLog.length === 1, 'the gate closed once');
  check(summary.attempted === 1, 'the cycle returned normally having attempted only the unit in hand');
  const held = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM retrieval_retries WHERE lease_owner IS NOT NULL');
  check((held[0]?.n ?? -1) === 0, 'no unit lease is left held after the stop');

  console.log('\nfinish and safe resume');
  await rc.concludeRun();
  m = await getModule(db, MOD);
  check(m?.reportedOperational === 'stopped' && m.inFlight === 0 && m.resources.length === 0, 'a finished run reports stopped with nothing in flight and nothing held (never ages into heartbeat_stale)');
  await setDesired(db, MOD, 'on', 'operator');
  const rc2 = createUnitRuntimeControl({ moduleKey: MOD, hostModuleKey: HOST, dbPath: file, fenceActive: () => false, heartbeatMs: 60_000 });
  await rc2.start();
  started.length = 0;
  // the first run reserved the lane's slot; the next run is a new period
  const gate2 = createAdmissionGate(() => rc2.admitted(), () => undefined, 0);
  await runExpiredRecheckCycle({ ...deps, shouldStop: () => gate2(), beginUnit: undefined, retrieve: async (req: { posting: { postingId: number; url: string } }) => { started.push(req.posting.postingId); return { accepted: false, outcome: 'inconclusive', reason: 'unverifiable', stage: 'http', retrievalUrl: req.posting.url, attempts: [] } as never; } } as never);
  check(started.length >= 1, 'after Start the next run takes units again');
  await rc2.concludeRun();

  console.log('\nmaintenance fence');
  const rc3 = createUnitRuntimeControl({ moduleKey: MOD, hostModuleKey: HOST, dbPath: file, fenceActive: () => true, heartbeatMs: 60_000 });
  const hb = (await db.query<{ heartbeat_at: string }>('SELECT heartbeat_at FROM runtime_module_state WHERE module_key = ?', [MOD]))[0].heartbeat_at;
  await rc3.start();
  check(!(await rc3.admitted()), 'fence: the lane reads locked (maintenance) without opening the database');
  await rc3.concludeRun();
  check((await db.query<{ heartbeat_at: string }>('SELECT heartbeat_at FROM runtime_module_state WHERE module_key = ?', [MOD]))[0].heartbeat_at === hb, 'fenced and idle: start/concludeRun write nothing');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
