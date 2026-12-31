// tests/reevaluation-characterization.test.ts — Task #786 / Issue #821: CHARACTERIZATION of the current Re-evaluation Cases semantics, written
// BEFORE any owner redesign so a replacement can be proven behaviour-preserving. It pins what src/retrieval-recheck.ts does today; it changes nothing.
// Covered here (the happy paths stay in reevaluation-cases.test.ts): evidence-gated identity repair NEGATIVES, terminal confirmation for a 404/410
// `unverifiable` record, the `unverifiable` outcome downgrade, and settle idempotency. The GET side effect is in reevaluation-get-side-effect.test.ts.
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
const dir = mkdtempSync(join(tmpdir(), 'scope-reeval-char-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const now = () => new Date().toISOString();
const later = () => new Date(Date.now() + 3_600_000);

try {
  const db = new DbDriver(join(dir, 'c.db'));
  await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const add = async (url: string, title: string, company = 'Acme') => {
    const r = await enrichPosting(db, { origin: 'email', url, provider: 'gmail:JobLeads', company, title, snapshot: snap });
    await resolveRetry(db, r.postingId!);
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
  const titleOf = async (id: number) => (await db.query<{ title: string }>('SELECT title FROM postings WHERE id = ?', [id]))[0].title;
  const open = (id: number, condition = 'title_mismatch') => requestPostingRecheck(db, { postingId: id, condition, requestedBy: 'po', now: now() });
  const jl = (hash: string) => `https://www.jobleads.com/us/job/role--new-york--${hash}`;

  console.log('\nidentity repair is evidence-gated: it needs the id proof, the matching job key and a really different page title');
  const noProof = await add(jl('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1'), 'Manager, New York, NY');
  await open(noProof);
  await lane(() => verified(false, 'jobleads:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', 'A Completely Different Page Title', 'Other Co'), [noProof]);
  const sNoProof = await settleReevaluationCases(db, now());
  check(sNoProof.settled.some((x) => x.outcome === 'verified') && (await titleOf(noProof)) === 'Manager, New York, NY', 'without the id proof the case settles verified and the stored title is NOT rewritten');

  const wrongKey = await add(jl('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2'), 'Manager, New York, NY');
  await open(wrongKey);
  await lane(() => verified(true, 'jobleads:ffffffffffffffffffffffffffffffff9', 'A Completely Different Page Title', 'Other Co'), [wrongKey]);
  const sWrong = await settleReevaluationCases(db, now());
  check(sWrong.settled.some((x) => x.outcome === 'verified') && (await titleOf(wrongKey)) === 'Manager, New York, NY', 'with a proof for ANOTHER job key the stored title is NOT rewritten');

  const sameTitle = await add(jl('cccccccccccccccccccccccccccccccc3'), 'Senior Engineer');
  await open(sameTitle);
  await lane(() => verified(true, 'jobleads:cccccccccccccccccccccccccccccccc3', 'senior  ENGINEER!', 'Acme'), [sameTitle]);
  const sSame = await settleReevaluationCases(db, now());
  const same = (await listCases(db)).find((c) => c.postingId === sameTitle)!;
  check(sSame.settled.some((x) => x.outcome === 'verified') && same.outcome === 'verified' && (await titleOf(sameTitle)) === 'Senior Engineer', 'a title that only differs by case/punctuation is not a correction (outcome verified, no write)');
  check(same.status === 'done' && same.after !== null && same.finishedAt !== null && (same.after as { reconciled: unknown }).reconciled === null, 'every settled case keeps a before and an after snapshot (reconciled=null when nothing was repaired)');

  console.log('\nterminal confirmation also covers an unverifiable 404/410 record, not only expired');
  const g404 = await add('https://jobs.example.org/g404', 'Gone 404');
  await db.exec("INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, reason, http_status, attempt_count, first_attempt_at, created_at, updated_at) VALUES (?, 'jobs.example.org', 'unverifiable', 'unavailable', 'http_404', 404, 1, ?, ?, ?)", [g404, now(), now(), now()]);
  const ref = await requestPostingRecheck(db, { postingId: g404, condition: 'manual', requestedBy: 'po', now: now() });
  check(ref.kind === 'refused' && ref.reason === 'terminal_needs_confirmation' && (await listCases(db)).every((c) => c.postingId !== g404), 'refused without confirmation, and NO case row is created');
  const okc = await requestPostingRecheck(db, { postingId: g404, condition: 'manual', requestedBy: 'po', confirmTerminal: true, now: now() });
  const rec404 = await getRetry(db, g404);
  check(okc.kind === 'created' && okc.case.confirmedTerminal && rec404?.status === 'pending', 'with confirmation the case is created confirmed and the record is re-opened (pending)');
  const again = await requestPostingRecheck(db, { postingId: g404, condition: 'manual', requestedBy: 'po', confirmTerminal: true, now: now() });
  check(again.kind === 'existing' && okc.kind === 'created' && again.case.id === okc.case.id, 'a repeated confirmed click reuses the open case (idempotent)');
  check((await requestPostingRecheck(db, { postingId: 987654, condition: 'x', requestedBy: 'po', now: now() })).kind === 'refused', 'an unknown posting is refused');

  console.log('\nthe unverifiable outcome narrows to the BOARD, never to the provider by itself');
  const bu = await add('https://boards.greenhouse.io/boardu/jobs/77', 'BU role', 'Acme');
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  await open(bu, 'manual');
  await db.exec("UPDATE retrieval_retries SET status = 'unverifiable', next_retry_at = NULL, attempt_count = 1, last_attempt_at = ?, http_status = NULL, reason = 'bot_wall' WHERE posting_id = ?", [new Date(Date.now() + 1000).toISOString(), bu]);
  const sU = await settleReevaluationCases(db, now());
  check(sU.settled.some((x) => x.outcome === 'unverifiable'), 'the case settles with outcome unverifiable');
  check((await getOnboardingState(db, 'greenhouse-api', 'boardu'))?.state === 'in_review' && (await getOnboardingState(db, 'greenhouse-api'))?.state === 'onboarded', 'the board goes to review, the provider stays onboarded');

  console.log('\nsettling is idempotent and a settled case is never reopened');
  const before = (await listCases(db)).map((c) => `${c.id}:${c.status}:${c.outcome}:${c.finishedAt}`).join('|');
  const s2 = await settleReevaluationCases(db, now());
  const after = (await listCases(db)).map((c) => `${c.id}:${c.status}:${c.outcome}:${c.finishedAt}`).join('|');
  check(s2.settled.length === 0 && before === after, 'a second settle changes no case and writes no outcome');
  const first = (await listCases(db)).find((c) => c.postingId === noProof)!;
  const reopened = await open(noProof);
  check(reopened.kind === 'created' && reopened.case.id !== first.id && (await getCase(db, first.id))!.status === 'done', 'after a case is done the same condition opens a NEW case; the old one stays done');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
