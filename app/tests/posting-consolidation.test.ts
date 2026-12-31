// tests/posting-consolidation.test.ts — Taiga SCOPE Issue #278 (Stories #335/#336). Historical consolidation of PROVEN
// duplicates: merges only postings whose URLs prove one job, keeps provenance/applications/human state, leaves similar
// and ambiguous postings alone, and is a no-op the second time. Throw-away database only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { applyPlan, buildPlan, groupSignature, verifyConsolidation } from '../src/posting-consolidation.ts';
import { captureState } from '../src/posting-consolidation-store.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const dir = mkdtempSync(join(tmpdir(), 'scope-consolidation-'));
const wd = (site: string, loc: string, req: string, title = 'Software-Engineer') => `https://acme.wd1.myworkdayjobs.com/${site}/job/${loc}/${title}_${req}`;

try {
  const db = new DbDriver(join(dir, 'c.db'));
  const now = '2026-10-11T00:00:00.000Z';
  const n = async (sql: string) => Number((await db.query<{ n: number }>(sql))[0].n);

  async function posting(title: string, company: string, url: string, opts: { desc?: string; state?: string } = {}): Promise<number> {
    const co = (await db.query<{ id: number }>('SELECT id FROM companies WHERE name = ?', [company]))[0]?.id
      ?? (await db.query<{ id: number }>('INSERT INTO companies (name, created_at) VALUES (?, ?) RETURNING id', [company, now]))[0].id;
    const p = (await db.query<{ id: number }>('INSERT INTO postings (company_id, title, created_at, updated_at, queue_state) VALUES (?, ?, ?, ?, ?) RETURNING id', [co, title, now, now, opts.state ?? 'pending']))[0].id;
    await db.exec('INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)', [p, 'workday-full', url, now, now]);
    await db.exec('INSERT INTO posting_facts (posting_id, title, company_name, description, extracted_at) VALUES (?, ?, ?, ?, ?)', [p, title, company, opts.desc ?? null, now]);
    return p;
  }

  // G1: one requisition under two career sites (proven). The second has a description, so it survives.
  const g1a = await posting('Software Engineer', 'Acme', wd('careers', 'USA-NY', 'JR100'));
  const g1b = await posting('Software Engineer', 'Acme', wd('careers_ext', 'USA-NY', 'JR100-1'), { desc: 'x'.repeat(300) });
  await db.exec('INSERT INTO requirements (posting_id, raw_text, created_at) VALUES (?, ?, ?)', [g1a, 'five years', now]);
  await db.exec("INSERT INTO posting_scores (posting_id, profile_id, score, algo_version, inputs_hash, scored_at, checked_at, is_best) VALUES (?, 'p1', 7, 'v1', 'h', ?, ?, FALSE)", [g1a, now, now]);
  // G2: a proven pair where the redundant posting is the one with the application (it must survive, application untouched).
  const g2a = await posting('Data Engineer', 'Acme', wd('careers', 'USA-TX', 'JR200'));
  const g2b = await posting('Data Engineer', 'Acme', wd('careers_ext', 'USA-TX', 'JR200'));
  await db.exec("INSERT INTO applications (id, pos, date, company, role, status, posting_id) VALUES (1, 1, '2026-10-01', 'Acme', 'Data Engineer', 'Applied', ?)", [g2b]);
  // SIMILAR ONLY: same company and title, two different requisitions/locations (never merged).
  const s1 = await posting('Platform Engineer', 'Acme', wd('careers', 'USA-NY', 'JR300'));
  const s2 = await posting('Platform Engineer', 'Acme', wd('careers', 'USA-CA', 'JR301'));
  // BLOCKED: same iCIMS job id, different titles (needs a human).
  const b1 = await posting('Senior Systems Engineer', 'Gd', 'https://careers-gd.icims.com/jobs/73938/senior-systems-engineer/job');
  const b2 = await posting('Advance Systems Engineer', 'Gd', 'https://careers-gd.icims.com/jobs/73938/advance-systems-engineer/job');
  // URL corrections: legacy ~~ wrapper and a trailing slash (nothing else holds the target form).
  const u1 = await posting('Quant Dev', 'Hrt', '~~https://www.hrt.example.com/jobs/1/~~');
  await db.exec("UPDATE applications SET notes = 'keep me' WHERE posting_id = ?", [g2b]);

  const plan = await buildPlan(db);
  const keys = plan.executable.map((g) => g.key);
  check(plan.executable.length === 2 && plan.blocked.length === 1 && plan.blocked[0].blockedBy.includes('titles differ'), 'two proven groups are executable and the iCIMS pair with different titles is blocked', { e: keys, b: plan.blocked.map((g) => g.blockedBy) });
  check(plan.executable.find((g) => g.members.some((m) => m.id === g1a))?.survivor === g1b, 'survivor rule: the posting with a description wins (G1)');
  check(plan.executable.find((g) => g.members.some((m) => m.id === g2a))?.survivor === g2b, 'survivor rule: the posting holding an application always survives (G2)');
  check(plan.similarOnly.length === 1 && plan.similarOnly[0].postings.includes(s1) && plan.similarOnly[0].postings.includes(s2) && ![...plan.executable, ...plan.blocked].some((g) => g.members.some((m) => m.id === s1 || m.id === s2)), 'same company+title with distinct identities is SIMILAR ONLY and in no proven group');
  check(plan.urlCorrections.length === 1 && plan.urlCorrections[0].postingId === u1 && plan.urlCorrections[0].to === 'https://www.hrt.example.com/jobs/1', 'the ~~-wrapped, slash-terminated URL is planned for correction');
  check(JSON.stringify(plan.executable.map(groupSignature)) === JSON.stringify((await buildPlan(db)).executable.map(groupSignature)), 'the plan is deterministic');

  // an approved list that omits G2 leaves G2 alone
  const before = await captureState(db);
  const g1sig = groupSignature(plan.executable.find((g) => g.members.some((m) => m.id === g1a))!);
  const partial = await applyPlan(db, { operationId: 'test-partial', approved: new Set([g1sig]) });
  check(partial.merged === 1 && partial.notApproved === 1 && await n('SELECT COUNT(*) AS n FROM postings WHERE id IN (' + g2a + ',' + g2b + ')') === 2, 'only approved groups are merged', partial.groups);

  const first = await applyPlan(db, { operationId: 'test-full' });
  const verification = await verifyConsolidation(db, before, { ...first, redundantRemoved: partial.redundantRemoved + first.redundantRemoved });
  check(first.merged === 1 && first.failed === 0, 'the remaining group merges', first.groups);
  check(verification.ok, 'verification: integrity, foreign keys, no orphans, history kept, human state unchanged', verification.checks.filter((c) => !c.ok));
  check(await n(`SELECT COUNT(*) AS n FROM postings WHERE id IN (${g1a}, ${g2a})`) === 0 && await n(`SELECT COUNT(*) AS n FROM postings WHERE id IN (${g1b}, ${g2b}, ${s1}, ${s2}, ${b1}, ${b2}, ${u1})`) === 7, 'redundant postings are gone; survivors, similar-only, blocked and unrelated postings are untouched');
  check(await n(`SELECT COUNT(*) AS n FROM posting_sources WHERE posting_id = ${g1b}`) === 2 && await n(`SELECT COUNT(*) AS n FROM requirements WHERE posting_id = ${g1b}`) === 1, 'sources (provenance) and requirements moved to the survivor');
  check(await n(`SELECT COUNT(*) AS n FROM applications WHERE posting_id = ${g2b} AND notes = 'keep me'`) === 1, 'the application still points at its posting, untouched');
  const ev = await db.query<{ detail: string; posting_id: number }>("SELECT detail, posting_id FROM posting_enrichment_events WHERE outcome = 'merged' AND origin = 'historical-consolidation' ORDER BY id");
  const d = ev.map((e) => JSON.parse(e.detail));
  check(ev.length === 2 && d.every((x) => x.operationId && x.key && x.from && x.to) && d.some((x) => x.from === g1a && x.to === g1b && x.discarded.scores.length === 1), 'a merge event maps redundant -> survivor and keeps the discarded scores', d);
  check(await n(`SELECT canonical_url = 'https://www.hrt.example.com/jobs/1' AS n FROM posting_sources WHERE posting_id = ${u1}`) === 1, 'the stored URL was corrected to today\'s canonical form');

  const again = await applyPlan(db, { operationId: 'test-again' });
  check(again.merged === 0 && again.failed === 0 && again.urlCorrected.length === 0 && (await buildPlan(db)).executable.length === 0, 'a second run changes nothing (idempotent)');

  // Issue #355: one Workday requisition published for two locations is ONE proven group (the slug is not identity);
  // both location URLs and both fact rows survive; the same requisition under different titles is an identity conflict.
  const ml = new DbDriver(join(dir, 'ml.db'));
  const mpost = async (title: string, url: string, location: string, jobId: string | null) => {
    const co = (await ml.query<{ id: number }>('INSERT INTO companies (name, created_at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING id', ['Alto', now]))[0]?.id
      ?? (await ml.query<{ id: number }>('SELECT id FROM companies WHERE name = ?', ['Alto']))[0].id;
    const p = (await ml.query<{ id: number }>('INSERT INTO postings (company_id, title, created_at, updated_at) VALUES (?, ?, ?, ?) RETURNING id', [co, title, now, now]))[0].id;
    await ml.exec('INSERT INTO posting_sources (posting_id, provider, source_job_id, canonical_url, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)', [p, 'workday-full', jobId, url, now, now]);
    await ml.exec('INSERT INTO posting_facts (posting_id, title, company_name, location, extracted_at) VALUES (?, ?, ?, ?, ?)', [p, title, 'Alto', location, now]);
    return p;
  };
  const altoUrl = (loc: string, req: string, t = 'Staff-Software-Engineer') => `https://alto.wd1.myworkdayjobs.com/fuzehealthcareersite/job/${loc}/${t}_${req}`;
  const ca = await mpost('Staff Software Engineer', altoUrl('Remote---California', 'R201098-1'), '4 Locations', null);
  const tx = await mpost('Staff Software Engineer', altoUrl('Remote---Texas', 'R201098-1'), '3 Locations', 'R201098-1');
  const c1 = await mpost('Backend Engineer', altoUrl('Remote---Ohio', 'R555-1', 'Backend-Engineer'), '1 Location', null);
  const c2 = await mpost('Product Designer', altoUrl('Remote---Utah', 'R555-1', 'Product-Designer'), '1 Location', null);
  const mlPlan = await buildPlan(ml);
  check(mlPlan.executable.length === 1 && new Set(mlPlan.executable[0].members.map((m) => m.id)).size === 2 && mlPlan.executable[0].members.some((m) => m.id === ca) && mlPlan.executable[0].members.some((m) => m.id === tx), 'California and Texas of one requisition are ONE proven, executable group');
  check(mlPlan.blocked.length === 1 && mlPlan.blocked[0].blockedBy.includes('titles differ') && mlPlan.blocked[0].members.some((m) => m.id === c1) && mlPlan.blocked[0].members.some((m) => m.id === c2), 'the same requisition with different titles is an identity conflict: blocked, never merged');
  const mlBefore = await captureState(ml);
  const mlRun = await applyPlan(ml, { operationId: 'test-multi-location' });
  const mlVerify = await verifyConsolidation(ml, mlBefore, mlRun);
  const survivor = mlRun.groups[0].survivor;
  const urls = (await ml.query<{ canonical_url: string }>('SELECT canonical_url FROM posting_sources WHERE posting_id = ?', [survivor])).map((r) => r.canonical_url).sort();
  check(mlRun.merged === 1 && mlVerify.ok && urls.length === 2 && urls[0].includes('Remote---California') && urls[1].includes('Remote---Texas'), 'F. after consolidation the survivor keeps BOTH location URLs as sources', { urls, v: mlVerify.checks.filter((c) => !c.ok) });
  check(await ml.query<{ n: number }>('SELECT COUNT(*) AS n FROM posting_facts WHERE posting_id = ?', [survivor]).then((r) => Number(r[0].n)) === 2, 'F. both fact rows (each with its own location text) are kept');
  check(await ml.query<{ n: number }>('SELECT COUNT(*) AS n FROM postings WHERE id IN (?, ?)', [c1, c2]).then((r) => Number(r[0].n)) === 2, 'the conflicting pair is untouched');
  await ml.close();
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
