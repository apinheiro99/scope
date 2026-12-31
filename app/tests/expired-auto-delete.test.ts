// tests/expired-auto-delete.test.ts — purge: age, grace, protected postings, tombstone, no re-creation.
import { pass, fail } from './helpers.mjs';
import { createHermeticDb } from './support/hermetic-db.ts';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { expirePosting } from '../src/liveness-store.ts';
import { readGraceDays, runAutoDelete } from '../src/expired-auto-delete.ts';
import { deletePostingGuarded } from '../src/retrieval-outcome-policy.ts';
import { recordAttempt, registerRetry } from '../src/retrieval-retry-store.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const hermetic = createHermeticDb({ prefix: 'scope-auto-del-' });
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const day = 86_400_000;
try {
  const db = new DbDriver(hermetic.path);
  // The onboarding entry gate has its own suite; here a new posting is not held.
  await db.query("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const add = (n: number, postedAt: string | null = null) =>
    enrichPosting(db, { origin: 'ats', url: `https://jobs.example.org/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, postedAt, snapshot: snap });
  const exists = async (id: number) => (await db.query('SELECT 1 FROM postings WHERE id = ?', [id])).length === 1;
  const old = new Date(Date.now() - 90 * day).toISOString();
  const aged = Number((await add(1)).postingId);
  const gone = Number((await add(2)).postingId);
  const applied = Number((await add(3)).postingId);
  await db.exec('UPDATE postings SET posted_at = ? WHERE id IN (?, ?)', [old, aged, applied]);
  await db.exec("INSERT INTO applications(id,pos,date,company,role,status,posting_id) VALUES(1,1,'2026-09-01','Acme','Role','Applied',?)", [applied]);
  await expirePosting(db, gone, { code: 'board_absent' });

  check((await readGraceDays(db)) === 7, 'the grace defaults to seven days');
  const first = await runAutoDelete(db);
  check(first.agedOut === 1 && first.deleted === 0, 'an old posting is expired, and nothing is deleted inside the grace');
  await db.exec("INSERT INTO runtime_settings(key,value,updated_at) VALUES('expired_auto_delete_batch_size','1','2026-01-01')");
  const report = await runAutoDelete(db, { now: new Date(Date.now() + 8 * day), forceDryRun: true });
  check(report.wouldDelete === 2 && report.deleted === 0 && (await exists(gone)), 'the report counts every posting past the grace and deletes nothing');
  const later = await runAutoDelete(db, { now: new Date(Date.now() + 8 * day) });
  check(later.deleted === 2 && !(await exists(aged)) && !(await exists(gone)), 'expired postings are deleted after the grace, whatever the reason, with no cap per pass');
  check(await exists(applied), 'a posting with an application is kept');
  const again = await add(2);
  check(again.inserted === false && again.postingId === null, 'a tombstoned posting is not re-created');
  const stale = await add(4, old);
  check(stale.inserted === false && stale.postingId === null, 'a listing already older than the limit is not created');

  // PO 2026-12-27: no junk. Certain expiry, unverifiable and wrong-job postings go without waiting the grace.
  const now = new Date().toISOString();
  const settle = async (n: number, status: 'expired' | 'mismatch' | 'unverifiable', reason: string, over: { httpStatus?: number; hold?: string } = {}) => {
    const id = Number((await add(n)).postingId);
    await registerRetry(db, { postingId: id, provider: 'x', failureClass: 'rate_limited', now });
    await recordAttempt(db, id, {
      status, failureClass: status === 'expired' ? 'listing_or_expired' : status, reason, httpStatus: over.httpStatus, now, nextRetryAt: null,
      evidence: status === 'mismatch' ? { structured: true, reasons: [reason] } : undefined,
    });
    if (status === 'expired') await expirePosting(db, id, { code: 'retrieval_expired' });
    if (over.hold) await db.exec('UPDATE postings SET onboarding_hold = ? WHERE id = ?', [over.hold, id]);
    return id;
  };
  const certain = await settle(10, 'expired', 'http_410', { httpStatus: 410 });
  const unsure = await settle(11, 'expired', 'expired_text');
  const blind = await settle(12, 'unverifiable', 'request_failed');
  const held = await settle(13, 'unverifiable', 'request_failed', { hold: 'provider_canary' });
  const wrong = await settle(14, 'mismatch', 'title_contradicts');
  const noted = await settle(15, 'unverifiable', 'request_failed');
  await db.exec("INSERT INTO applications(id,pos,date,company,role,status,url,notes) VALUES(2,2,'2026-09-01','Acme','Role','Evaluated','https://jobs.example.org/15','call back')");

  // An application or a note may carry no link at all: company and role (without the annotations) identify the job.
  const byRole = await settle(17, 'unverifiable', 'request_failed');
  await db.exec("UPDATE postings SET title = 'Role 17 (Remote, US)' WHERE id = ?", [byRole]);
  await db.exec("INSERT INTO applications(id,pos,date,company,role,status) VALUES(3,3,'2026-09-01','ACME','Role 17','Evaluated')");
  const annotated = await settle(18, 'unverifiable', 'request_failed');
  await db.exec("UPDATE postings SET title = 'Role 18~~ — evaluated, report 018' WHERE id = ?", [annotated]);

  const purge = await runAutoDelete(db);
  check(await exists(byRole), 'a posting is kept when an application names its company and role, with no link');
  check(!(await exists(annotated)), 'a note in the title alone does not keep a posting');
  check(!(await exists(certain)) && (await exists(unsure)), 'expiry with 100% certainty is deleted at once; a less certain one waits the grace');
  check(!(await exists(blind)) && (await exists(held)), 'an unverifiable posting is deleted unless onboarding is still working on it');
  check(!(await exists(wrong)), 'a posting whose page shows another job is deleted');
  check((await exists(noted)) && purge.deleted === 4, 'a posting with an application note is kept, even when only the link matches');
  check((await deletePostingGuarded(db, noted)).refused === 'protected_application', 'no delete path removes it');
  for (const n of [10, 12, 14]) check((await add(n)).postingId === null, `deleted posting ${n} does not come back`);
  const blockedAgain = await enrichPosting(db, { origin: 'ats', url: 'https://jobs.example.org/12', provider: 'x', company: 'Acme', title: 'Role 12', resolution: { class: 'blocked' }, snapshot: snap } as never);
  check(blockedAgain.postingId === null, 'a blocked read does not bring a deleted posting back');

  const manual = Number((await add(16)).postingId);
  check((await deletePostingGuarded(db, manual)).deleted && (await add(16)).postingId === null, 'a posting deleted by hand does not come back');
  await db.close();
} finally {
  await hermetic.dispose();
}
