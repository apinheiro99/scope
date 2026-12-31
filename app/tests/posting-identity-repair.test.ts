// tests/posting-identity-repair.test.ts — Taiga SCOPE Story #487 / Task #491. Throw-away database only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { repairPostingIdentity, type IdentityRepairItem } from '../src/posting-identity-repair.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const dir = mkdtempSync(join(tmpdir(), 'scope-identity-repair-'));
const URL_ = 'https://www.linkedin.com/comm/jobs/view/4469168876';
try {
  const db = new DbDriver(join(dir, 'scope-test'));
  const created = await enrichPosting(db, {
    origin: 'email', url: URL_, provider: 'gmail:LinkedIn Job Alerts', company: 'Scale AI', title: 'AI Advisory Consultant',
    snapshot: { contentType: 'application/json', sourceMethod: 'email', payload: '{}', captureStatus: 'success' },
  });
  const id = created.postingId!;
  const one = async (sql: string, args: unknown[] = []) => (await db.query<any>(sql, args))[0];
  const before = {
    source: await one('SELECT canonical_url, provider, source_job_id FROM posting_sources WHERE posting_id = ?', [id]),
    facts: (await one('SELECT COUNT(*) AS n FROM posting_facts WHERE posting_id = ?', [id])).n,
    state: (await one('SELECT queue_state FROM postings WHERE id = ?', [id])).queue_state,
  };
  const item: IdentityRepairItem = {
    postingId: id, expected: { title: 'AI Advisory Consultant', company: 'Scale AI' }, corrected: { title: 'Financial Advisor - Delray Beach, FL', company: 'TD' },
    jobKey: 'linkedin:4469168876', evidence: { source: 'test' },
  };

  const dry = await repairPostingIdentity(db, [item], { dryRun: true });
  check(dry[0].status === 'would_repair' && (await one('SELECT title FROM postings WHERE id = ?', [id])).title === 'AI Advisory Consultant', 'dry run reports the repair and writes nothing');

  const wrongKey = await repairPostingIdentity(db, [{ ...item, jobKey: 'linkedin:4400000000' }], { dryRun: false });
  check(wrongKey[0].status === 'skipped' && wrongKey[0].reason === 'evidence_does_not_name_the_stored_link', 'evidence for another job id is refused');
  const stale = await repairPostingIdentity(db, [{ ...item, expected: { title: 'Something else', company: 'Scale AI' } }], { dryRun: false });
  check(stale[0].status === 'skipped' && stale[0].reason === 'changed_since_plan', 'a posting that changed since the plan is skipped');

  const applied = await repairPostingIdentity(db, [item], { dryRun: false });
  const after = await one('SELECT p.title, c.name AS company FROM postings p JOIN companies c ON c.id = p.company_id WHERE p.id = ?', [id]);
  check(applied[0].status === 'repaired' && after.title === 'Financial Advisor - Delray Beach, FL' && after.company === 'TD', 'title and company are corrected', after);
  const src = await one('SELECT canonical_url, provider, source_job_id FROM posting_sources WHERE posting_id = ?', [id]);
  check(JSON.stringify(src) === JSON.stringify(before.source), 'posting_sources (canonical URL, provider, job id) is untouched', src);
  check((await one('SELECT queue_state FROM postings WHERE id = ?', [id])).queue_state === before.state, 'queue state is untouched');
  check((await one('SELECT COUNT(*) AS n FROM posting_facts WHERE posting_id = ?', [id])).n === before.facts + 1 && (await one("SELECT COUNT(*) AS n FROM posting_facts WHERE posting_id = ? AND company_name = 'Scale AI'", [id])).n >= 1, 'a new fact row is appended; the older facts remain');
  const snap = await one("SELECT payload FROM posting_snapshots WHERE source_method = 'identity-repair'");
  check(JSON.parse(snap.payload).previous.title === 'AI Advisory Consultant', 'the snapshot records the replaced values', snap);
  const withLoc = await repairPostingIdentity(db, [{ ...item, expected: { title: 'Financial Advisor - Delray Beach, FL', company: 'TD' }, corrected: { title: 'Financial Advisor - Delray Beach, FL', company: 'TD', location: 'Delray Beach, FL' } }], { dryRun: false });
  check(withLoc[0].status === 'repaired' && (await one("SELECT location FROM posting_facts WHERE posting_id = ? ORDER BY id DESC LIMIT 1", [id])).location === 'Delray Beach, FL', 'a corrected location is appended as a fact');
  const again = await repairPostingIdentity(db, [item], { dryRun: false });
  check(again[0].status === 'skipped' && again[0].reason === 'changed_since_plan', 're-running is a no-op');
  await db.close();
} catch (e) {
  fail(`unexpected exception: ${(e as Error).stack}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
