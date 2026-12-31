// tests/reevaluation-settlement-hook.test.ts — Task #786 / Issue #821: Re-evaluation Cases settle on the governed retrieval COMPLETION (the worker's
// onAttemptCompleted hook), not on a GET. Real worker with a stub ladder. Covered: the verified branch (title reconciled, audit kept), the terminal branch,
// a throttled attempt (running, never an outcome), a paced yield (no request, no settlement), idempotency, and that the production runner wires the hook.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync, ROOT } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { getRetry, resolveRetry } from '../src/retrieval-retry-store.ts';
import { runRetryCycle } from '../src/retrieval-retry-worker.ts';
import { getCase, listCases, reevaluationCatchUp, reevaluationSettlementHook, requestPostingRecheck } from '../src/retrieval-recheck.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-reeval-hook-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const now = () => new Date().toISOString();
const later = () => new Date(Date.now() + 3_600_000);

try {
  const db = new DbDriver(join(dir, 'h.db'));
  await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const add = async (url: string, title: string, company = 'Acme') => {
    const r = await enrichPosting(db, { origin: 'email', url, provider: 'gmail:JobLeads', company, title, snapshot: snap });
    await resolveRetry(db, r.postingId!);
    return r.postingId!;
  };
  const hook = reevaluationSettlementHook();
  const lane = (retrieve: (u: string) => LadderOutcome, ids: number[]) =>
    runRetryCycle({ db, postingIds: ids, now: later, retrieve: async (req) => retrieve(req.posting.url), log: () => undefined, random: () => 0.5, onAttemptCompleted: hook });
  const base = { stage: 'http', retrievalUrl: 'u', attempts: [] } as const;
  const verified = (key: string, title: string, company: string): LadderOutcome => ({
    ...base, accepted: true, outcome: 'verified', reason: 'title_match',
    guard: { outcome: 'verified', accepted: true, evidence: { idProof: true, foundKey: key, wantedKey: key } },
    page: { structured: true, titles: [title], textLength: 400, descriptionLength: 400, text: 'A real description of the job.', company },
  } as unknown as LadderOutcome);
  const caseOf = async (postingId: number) => (await listCases(db)).find((c) => c.postingId === postingId)!;
  const titleOf = async (id: number) => (await db.query<{ title: string }>('SELECT title FROM postings WHERE id = ?', [id]))[0].title;

  console.log('\nverified branch: the case settles by itself, with the identity repair and its audit');
  const p = await add('https://www.jobleads.com/us/job/role--new-york--dddddddddddddddddddddddddddddddd4', 'Manager, New York, NY');
  const created = await requestPostingRecheck(db, { postingId: p, condition: 'title_mismatch', requestedBy: 'po', now: now() });
  check(created.kind === 'created' && created.case.status === 'queued', 'the case starts queued');
  await lane(() => verified('jobleads:dddddddddddddddddddddddddddddddd4', 'Financial Risk Technology Engineering - Manager', 'Ernst & Young Advisory'), [p]);
  const c = await caseOf(p);
  check(c.status === 'done' && c.outcome === 'title_reconciled' && (await titleOf(p)).startsWith('Financial Risk'), 'no GET and no manual settle: the retrieval completion closed the case as title_reconciled and repaired the title');
  check((c.before as { title: string }).title === 'Manager, New York, NY' && (c.after as { title: string }).title.startsWith('Financial') && c.finishedAt !== null, 'before and after snapshots are preserved');
  const stable = JSON.stringify(await getCase(db, c.id));
  await lane(() => verified('jobleads:dddddddddddddddddddddddddddddddd4', 'Other', 'X'), [p]);
  check(JSON.stringify(await getCase(db, c.id)) === stable, 'a later completion does not change a settled case (idempotent)');

  console.log('\nterminal branch: a proven-gone posting settles the case as expired');
  const g = await add('https://jobs.example.org/gone1', 'Gone role');
  await requestPostingRecheck(db, { postingId: g, condition: 'manual', requestedBy: 'po', now: now() });
  await lane(() => ({ ...base, accepted: false, outcome: 'unavailable', reason: 'http_410' } as LadderOutcome), [g]);
  const gc = await caseOf(g);
  check(gc.status === 'done' && gc.outcome === 'expired' && gc.after !== null, 'an HTTP 410 (terminal expired) completion closed the case as expired with its after snapshot');

  console.log('\nthrottled attempt: running, never an outcome');
  const w = await add('https://jobs.example.org/wait1', 'Wait role');
  await requestPostingRecheck(db, { postingId: w, condition: 'manual', requestedBy: 'po', now: now() });
  await lane(() => ({ ...base, accepted: false, outcome: 'rate_limited', reason: 'http_429' } as LadderOutcome), [w]);
  const wc = await caseOf(w);
  check(wc.status === 'running' && wc.outcome === null && (await getRetry(db, w))?.status === 'throttled', 'a 429 marks the case running and settles nothing (no downgrade evidence)');

  console.log('\npaced yield: no request was made, so nothing settles and the case is not even running');
  const y = await add('https://jobs.example.org/yield1', 'Yield role');
  await requestPostingRecheck(db, { postingId: y, condition: 'manual', requestedBy: 'po', now: now() });
  await lane(() => ({ outcome: 'unavailable', accepted: false, stage: null, reason: 'paced_wait', retrievalUrl: 'u', attempts: [], paced: { untilMs: Date.now() + 120_000, resume: { stage: 'http', attempts: [], best: null } } } as unknown as LadderOutcome), [y]);
  const yc = await caseOf(y);
  check(yc.status === 'queued' && yc.outcome === null, 'a paced yield leaves the case queued');

  console.log('\nisolation: the hook settles ONLY the attempted posting (every condition of it), never a scan of all open cases');
  const A = await add('https://www.jobleads.com/us/job/role--boston--eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee5', 'Role A');
  const B = await add('https://jobs.example.org/iso-b', 'Role B');
  await requestPostingRecheck(db, { postingId: A, condition: 'cond_one', requestedBy: 'po', now: now() });
  await requestPostingRecheck(db, { postingId: A, condition: 'cond_two', requestedBy: 'po', now: now() });
  await requestPostingRecheck(db, { postingId: B, condition: 'manual', requestedBy: 'po', now: now() });
  await resolveRetry(db, B); // B's governed lane already left (it would settle as verified if anything scanned it)
  await lane(() => verified('jobleads:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee5', 'Role A', 'Acme'), [A]);
  const aCases = (await listCases(db)).filter((x) => x.postingId === A);
  check(aCases.length === 2 && aCases.every((x) => x.status === 'done' && x.outcome === 'verified'), 'one attempt on A settled BOTH of its conditions');
  check((await caseOf(B)).status === 'queued', "B's case was not touched by A's attempt (no cross-posting settlement)");
  const aSnap = JSON.stringify(aCases);
  await lane(() => verified('jobleads:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee5', 'Role A', 'Acme'), [A]);
  check(JSON.stringify((await listCases(db)).filter((x) => x.postingId === A)) === aSnap && (await caseOf(B)).status === 'queued', 'repeated attempts on A change neither A (settled) nor B');

  console.log('\ncatch-up: a contained settlement failure leaves the case open and the existing all-open sweep settles it, with no GET');
  const logged: string[] = [];
  const brokenDb = new Proxy(db, { get(t, k, r) {
    if (k === 'query') return () => { throw new Error('injected: database is locked'); };
    const v = Reflect.get(t, k, r); return typeof v === 'function' ? v.bind(t) : v;
  } }) as DbDriver;
  await reevaluationSettlementHook((e) => logged.push(e))(brokenDb, B, now());
  check(logged.includes('reevaluation.settle_failed') && (await caseOf(B)).status === 'queued', 'the hook swallowed the failure (the retrieval is not failed), logged it and left the case open');
  const swept = await reevaluationCatchUp(db, now());
  check(swept.settled.some((x) => x.outcome === 'verified') && (await caseOf(B)).status === 'done' && (await caseOf(B)).outcome === 'verified', 'the catch-up sweep settles the stranded case');
  check((await reevaluationCatchUp(db, now())).settled.length === 0, 'and a second sweep settles nothing (idempotent)');
  check(!/reevaluationCatchUp/.test(readFileSync(join(ROOT, 'src/retrieval-retry-run.ts'), 'utf8')) && /reevaluationCatchUp\(db/.test(readFileSync(join(ROOT, 'src/onboarding-orchestrator-run.ts'), 'utf8')), 'the catch-up is wired only to the onboarding strategy-health maintenance lane (retrieval-retry-run.ts is scoped-only)');

  console.log('\nthe production runner wires the hook');
  check(/onAttemptCompleted:\s*reevaluationSettlementHook\(/.test(readFileSync(join(ROOT, 'src/retrieval-retry-run.ts'), 'utf8')), 'src/retrieval-retry-run.ts passes reevaluationSettlementHook to the worker');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
