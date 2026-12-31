// tests/retrieval-reconcile.test.ts — Taiga SCOPE Task #686 (Story #680): FULL RECONCILIATION registers the next work item for
// every unproved posting (expired included), respects content holds, never resets an existing record, and is idempotent.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { reconcileAllPostings } from '../src/retrieval-intake.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-reconcile-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const T0 = '2026-10-14T12:00:00.000Z';
try {
  const db = new DbDriver(join(dir, 'r.db'));
  const mk = async (n: number) => (await enrichPosting(db, { origin: 'ats', url: `https://h${n}.example.org/j/${n}`, provider: 'x', company: 'Acme', title: `R${n}`, snapshot: snap })).postingId!;
  const [a, b, c, d] = [await mk(1), await mk(2), await mk(3), await mk(4)];
  // a: legacy posting with no record (expired without proof); b: content hold; c: verified; d: has a retry with 2 attempts
  await db.query('DELETE FROM retrieval_retries WHERE posting_id IN (?, ?, ?)', [a, b, c]);
  await db.query("UPDATE postings SET queue_state = 'expired' WHERE id = ?", [a]);
  await db.query("UPDATE postings SET onboarding_hold = 'description_insufficient' WHERE id = ?", [b]);
  await db.query("INSERT INTO liveness_events (posting_id, code, source, observed_at) VALUES (?, 'retrieval_verified', 'test', ?)", [c, T0]).catch(() => undefined);
  await db.query('UPDATE retrieval_retries SET attempt_count = 2 WHERE posting_id = ?', [d]);
  const dry = await reconcileAllPostings(db, { now: T0, dryRun: true });
  check(dry.registered === 0 && dry.unproved >= 1, 'dry run counts and writes nothing');
  const r = await reconcileAllPostings(db, { now: T0 });
  check((await db.query('SELECT 1 FROM retrieval_retries WHERE posting_id = ?', [a])).length === 1, 'expired posting without proof gets its next work item');
  check((await db.query('SELECT 1 FROM retrieval_retries WHERE posting_id = ?', [b])).length === 0, 'content hold is respected');
  check((await db.query<{ attempt_count: number }>('SELECT attempt_count FROM retrieval_retries WHERE posting_id = ?', [d]))[0].attempt_count === 2, 'existing record is not reset');
  check((await db.query<{ queue_state: string }>('SELECT queue_state FROM postings WHERE id = ?', [a]))[0].queue_state === 'expired', 'posting row is not modified');
  check(r.registered >= 1 && (await reconcileAllPostings(db, { now: T0 })).registered === 0, 'idempotent: a second run registers nothing');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
