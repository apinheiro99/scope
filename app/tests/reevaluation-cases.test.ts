// tests/reevaluation-cases.test.ts — Taiga SCOPE Story #614 / Tasks #644-#646 (Epic #608): idempotent re-evaluation cases,
// governed-lane routing, narrow downgrade and the proving cases #5191 (title reconciliation by cause) and #605 (guard mismatch).
// Real migrations and worker with a stub ladder; throw-away databases; no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { getOnboardingState, setOnboardingState } from './support/lane-state-fixture.ts';
import { getRetry, resolveRetry } from '../src/retrieval-retry-store.ts';
import { runRetryCycle } from '../src/retrieval-retry-worker.ts';
import { getCase, listCases, requestPostingRecheck, settleReevaluationCases } from '../src/retrieval-recheck.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-reeval-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const now = () => new Date().toISOString();
const later = () => new Date(Date.now() + 3_600_000);

try {
  const db = new DbDriver(join(dir, 'r.db'));
  await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const add = async (url: string, title: string, company = 'Acme') => {
    const r = await enrichPosting(db, { origin: 'email', url, provider: 'gmail:JobLeads', company, title, snapshot: snap });
    await resolveRetry(db, r.postingId!); // verified earlier: no record
    return r.postingId!;
  };
  const lane = (retrieve: (u: string) => LadderOutcome, ids: number[]) =>
    runRetryCycle({ db, postingIds: ids, now: later, retrieve: async (req) => retrieve(req.posting.url), log: () => undefined, random: () => 0.5 });
  const base = { stage: 'http', retrievalUrl: 'u', attempts: [] } as const;
  const verified = (idProof: boolean, key: string, title: string, company: string): LadderOutcome => ({
    ...base, accepted: true, outcome: 'verified', reason: 'title_match',
    guard: { outcome: 'verified', accepted: true, evidence: { idProof, foundKey: key, wantedKey: key } },
    page: { structured: true, titles: [title], textLength: 400, descriptionLength: 400, text: 'A real description of the job.', company },
  } as unknown as LadderOutcome);

  console.log('\nidempotent cases through the governed lane');
  const url5191 = 'https://www.jobleads.com/us/job/fs-technology-consulting-manager--new-york--ee0a0e97508ee39df765961dd6bbe509f';
  const p5191 = await add(url5191, 'Manager, New York, NY');
  const r1 = await requestPostingRecheck(db, { postingId: p5191, condition: 'title_mismatch', requestedBy: 'po', now: now() });
  const r2 = await requestPostingRecheck(db, { postingId: p5191, condition: 'title_mismatch', requestedBy: 'po', now: now() });
  check(r1.kind === 'created' && r2.kind === 'existing' && r1.kind === 'created' && r2.kind === 'existing' && r2.case.id === r1.case.id, 'a repeated click reuses the open case (one case per posting + condition)');
  const rec = await getRetry(db, p5191);
  check(rec?.status === 'pending' && rec.reason === 'reevaluation', 'the fresh fetch is a retry record in the governed lane, due now (no direct host call)');
  check(r1.kind === 'created' && r1.case.status === 'queued' && (r1.case.before as { title: string }).title === 'Manager, New York, NY', 'the case starts queued with an immutable before snapshot');
  const other = await requestPostingRecheck(db, { postingId: p5191, condition: 'description_quality', requestedBy: 'po', now: now() });
  check(other.kind === 'created' && other.case.id !== (r1.kind === 'created' ? r1.case.id : -1), 'a different content condition is a different case');
  check((await requestPostingRecheck(db, { postingId: 999999, condition: 'x', requestedBy: 'po', now: now() })).kind === 'refused', 'an unknown posting is refused');

  console.log('\n#5191: title reconciled by cause, auditable');
  await lane(() => verified(true, 'jobleads:ee0a0e97508ee39df765961dd6bbe509f', 'Financial Services Technology Consulting, Financial Risk Technology (FRT) Engineering - Manager', 'Ernst & Young Advisory'), [p5191]);
  await db.exec("INSERT INTO liveness_events (posting_id, result, code, reason, checked_at, evidence) VALUES (?, 'active', 'retrieval_verified', 'title_match', ?, ?)",
    [p5191, now(), JSON.stringify({ rung: 'structured', stage: 'http', signal: 'title_match', outcome: 'verified' })]);
  const s = await settleReevaluationCases(db, now());
  const c5191 = (await getCase(db, r1.kind === 'created' ? r1.case.id : 0))!;
  check(c5191.status === 'done' && c5191.outcome === 'title_reconciled', 'the case settles done with outcome title_reconciled');
  check(((await db.query<{ title: string }>('SELECT title FROM postings WHERE id = ?', [p5191]))[0].title).startsWith('Financial Services Technology Consulting'), 'the posting title now comes from the verified page (cause-level, not a row edit)');
  check((c5191.before as { title: string }).title === 'Manager, New York, NY' && (c5191.after as { title: string }).title.startsWith('Financial'), 'before/after snapshots record what was replaced');
  const ev = (c5191.after as { evidence: { rung: string; signal: string } | null }).evidence;
  check(ev?.rung === 'structured' && ev.signal === 'title_match', 'the settled case cites the ladder evidence (rung, signal) persisted by the lane');
  const audit = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM posting_snapshots s JOIN posting_sources x ON x.id = s.posting_source_id WHERE x.posting_id = ? AND s.content_type = 'application/vnd.scope.identity-repair+json'", [p5191]);
  check(audit[0].n === 1 && s.settled.some((x) => x.outcome === 'title_reconciled'), 'the repair left one evidence snapshot (the existing evidence-gated repair path)');
  check((await settleReevaluationCases(db, now())).settled.length === 0, 'settling again changes nothing (idempotent)');

  console.log('\n#605: a guard mismatch is handled by the same mechanism and never reconciles');
  const mismatch = (): LadderOutcome => ({ ...base, accepted: false, outcome: 'mismatch', reason: 'title_mismatch' } as LadderOutcome);
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded');
  const mk = async (board: string, n: number) => add(`https://boards.greenhouse.io/${board}/jobs/${n}`, `Role ${n}`);
  const m1 = await mk('b1', 1), m2 = await mk('b2', 2), m3 = await mk('b3', 3);
  const t1 = await db.query<{ title: string }>('SELECT title FROM postings WHERE id = ?', [m1]);
  await requestPostingRecheck(db, { postingId: m1, condition: 'identity_mismatch', requestedBy: 'po', now: now() });
  await lane(mismatch, [m1]);
  const s1 = await settleReevaluationCases(db, now());
  check(s1.settled[0]?.outcome === 'mismatch' && (await db.query<{ title: string }>('SELECT title FROM postings WHERE id = ?', [m1]))[0].title === t1[0].title, 'a mismatch settles as mismatch and rewrites nothing');
  check((await getOnboardingState(db, 'greenhouse-api', 'b1'))?.state === 'in_review' && (await getOnboardingState(db, 'greenhouse-api'))?.state === 'onboarded', 'one case puts only the BOARD in review; the provider is untouched');
  await requestPostingRecheck(db, { postingId: m2, condition: 'identity_mismatch', requestedBy: 'po', now: now() });
  await lane(mismatch, [m2]);
  await settleReevaluationCases(db, now());
  check((await getOnboardingState(db, 'greenhouse-api'))?.state === 'onboarded', 'two failing boards are still below the configured threshold (3)');
  await requestPostingRecheck(db, { postingId: m3, condition: 'identity_mismatch', requestedBy: 'po', now: now() });
  await lane(mismatch, [m3]);
  await settleReevaluationCases(db, now());
  check((await getOnboardingState(db, 'greenhouse-api'))?.state === 'onboarded'
    && (await getOnboardingState(db, 'greenhouse-api', 'b3'))?.state === 'in_review',
    'cross-board posting evidence stays board-scoped and never invalidates a compiled Adapter');

  console.log('\na 429 is a wait, never evidence; terminal needs human confirmation');
  const limited = (): LadderOutcome => ({ ...base, accepted: false, outcome: 'rate_limited', reason: 'http_429' } as LadderOutcome);
  const w = await add('https://jobs.example.org/w1', 'W1');
  await requestPostingRecheck(db, { postingId: w, condition: 'manual', requestedBy: 'po', now: now() });
  await lane(limited, [w]);
  const sw = await settleReevaluationCases(db, now());
  const cw = (await listCases(db)).find((c) => c.postingId === w)!;
  check(sw.settled.length === 0 && cw.status === 'running', 'a throttled attempt keeps the case running: no outcome, no downgrade');
  const gone = await add('https://jobs.example.org/g1', 'G1');
  await db.exec("INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, reason, http_status, attempt_count, first_attempt_at, created_at, updated_at) VALUES (?, 'jobs.example.org', 'expired', 'unavailable', 'http_410', 410, 1, ?, ?, ?)", [gone, now(), now(), now()]);
  const refused = await requestPostingRecheck(db, { postingId: gone, condition: 'manual', requestedBy: 'po', now: now() });
  check(refused.kind === 'refused' && refused.reason === 'terminal_needs_confirmation', 'a terminal 404/410/expired posting is not re-fetched without explicit confirmation');
  const confirmed = await requestPostingRecheck(db, { postingId: gone, condition: 'manual', requestedBy: 'po', confirmTerminal: true, now: now() });
  check(confirmed.kind === 'created' && confirmed.case.confirmedTerminal && (await getRetry(db, gone))?.status === 'pending', 'with confirmation the exceptional confirm fetch is queued');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
