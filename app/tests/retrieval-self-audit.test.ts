// tests/retrieval-self-audit.test.ts — the retrieval flow checks its own results and puts right what it can (Story #453).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { insertFacts } from '../src/posting-store.ts';
import { descriptionProblem, runSelfAudit, RETRIEVAL_RULES_VERSION } from '../src/retrieval-self-audit.ts';
import { getRetry, recordAttempt } from '../src/retrieval-retry-store.ts';
import { meaningfulLength } from '../src/retrieval-page-fields.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const good = 'We build things for customers.\n\nResponsibilities\n\n- Design systems that last\n- Run them in production\n- Mentor the team and review designs\n\n' + 'Qualifications include solid experience with distributed systems and a record of shipping. '.repeat(3);

check(descriptionProblem(null) === 'missing' && descriptionProblem('short') === 'too_short', 'a missing or tiny description is a problem');
check(descriptionProblem('x'.repeat(40) + ' ' + 'word '.repeat(80)) === 'flat', 'a long description without a single line break is flat');
check(descriptionProblem('<p>' + 'Real text here. '.repeat(30) + '</p>') === 'markup', 'markup is a problem');
check(descriptionProblem('-\n\n'.repeat(600) + 'Title only') === 'too_short', 'a page of empty bullets has no meaningful text');
check(descriptionProblem('Skip to main content\n\n' + 'Menu item\n'.repeat(30) + 'Sign out\n' + 'Real words about the job and the team and more. '.repeat(10)) === 'page_chrome', 'page chrome is a problem');
check(descriptionProblem(good) === null, 'a structured description is fine');
check(meaningfulLength('- \n\n - ') === 0 && meaningfulLength('Hello,   world!') === 11, 'meaningful length ignores separators');

const dir = mkdtempSync(join(tmpdir(), 'scope-selfaudit-'));
try {
  const db = new DbDriver(join(dir, 's.db'));
  const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
  const mk = async (n: number, desc: string | null, verified = true) => {
    const r = await enrichPosting(db, { origin: 'ats', url: `https://boards.example.com/acme/${n}`, provider: 'greenhouse-api', company: 'Acme', title: `Engineer ${n}`, snapshot: snap });
    await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [r.postingId!]);
    if (desc !== null) await insertFacts(db, { postingId: r.postingId!, snapshotId: null, companyName: 'Acme', description: desc, extractionMethod: 'heuristic' });
    if (verified) await db.exec("INSERT INTO liveness_events (posting_id, result, code, reason, checked_at) VALUES (?, 'active', 'retrieval_verified', 'seed', ?)", [r.postingId!, new Date().toISOString()]);
    return r.postingId!;
  };
  const okId = await mk(1, good);
  const noDesc = await mk(2, null);
  const flat = await mk(3, 'word '.repeat(120));
  const unverified = await mk(4, null, false);
  const now = new Date().toISOString();

  const first = await runSelfAudit(db, now);
  check(first.rulesRequeued === 0, 'the first run only records the rules version (nothing to undo yet)');
  check((await getRetry(db, noDesc)) !== null && (await getRetry(db, flat)) !== null, 'verified postings with a missing or flat description are sent for a fresh extraction');
  check((await getRetry(db, okId)) === null && (await getRetry(db, unverified)) === null, 'good descriptions and unverified postings are left alone');
  const rec = (await getRetry(db, noDesc))!;
  check(rec.failureClass === 'reprocess' && rec.reason === 'description_reextract' && rec.status === 'pending', 'through the one queue, as a reprocess');
  const again = await runSelfAudit(db, now);
  check(again.qualityRequeued === 0, 'a second run adds nothing (idempotent)');

  // rules version change: terminal UNVERIFIABLE records are tried once more
  const term = await mk(5, null, false);
  await db.exec("INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, reason, attempt_count, first_attempt_at, created_at, updated_at) VALUES (?, 'boards.example.com', 'unverifiable', 'listing_or_expired', 'no_job_page', 1, ?, ?, ?)", [term, now, now, now]);
  await db.exec("UPDATE runtime_settings SET value = 'older-rules' WHERE key = 'retrieval_rules_version_applied'");
  const changed = await runSelfAudit(db, now);
  const t = (await getRetry(db, term))!;
  check(changed.rulesRequeued === 1 && t.status === 'pending' && t.attemptCount === 0, 'a new rules version sends terminal UNVERIFIABLE records for a fresh attempt');
  const stored = (await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = 'retrieval_rules_version_applied'"))[0].value;
  check(stored === RETRIEVAL_RULES_VERSION, 'and the applied version is recorded');
  check(changed.verifiedRequeued >= 1 && (await getRetry(db, okId))?.reason === 'rules_recheck', 'verified postings go back through the queue too, so everyone is evaluated under the new rules');
  void recordAttempt;
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
