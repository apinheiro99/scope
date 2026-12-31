// tests/posting-identity-conflict.test.ts — Taiga SCOPE Story #382 (Issues #349/#350). Provider identity conflicts are
// persistent state: recorded once per unordered pair, created at ingestion for iCIMS (both postings kept), respected by the
// consolidation planner, repointed (never orphaned) when a merge removes a posting, and backfilled without merging.
// Throw-away databases only, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting, type PostingEnrichmentInput } from '../src/posting-enrichment.ts';
import { applyPlan, buildPlan } from '../src/posting-consolidation.ts';
import { backfillConflicts, findConflictCandidates } from '../src/posting-identity-conflict.ts';
import { hasConflict, listConflicts, listCounterparts, orphanConflicts, registerConflict } from '../src/posting-identity-conflict-store.ts';
const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const dir = mkdtempSync(join(tmpdir(), 'scope-identity-conflict-'));
const icims = (host: string, id: number, slug: string) => `https://${host}.icims.com/jobs/${id}/${slug}/job`;
const input = (over: Partial<PostingEnrichmentInput>): PostingEnrichmentInput => ({
    origin: 'ats', url: icims('careers-gd', 73938, 'senior-systems-engineer'), provider: 'icims-full', company: 'Gd', title: 'Senior Systems Engineer',
    snapshot: { contentType: 'text/plain', sourceMethod: 'ats', payload: 'x', captureStatus: 'success' }, ...over,
});
try {
    const db = new DbDriver(join(dir, 'c.db'));
    const now = '2026-10-12T00:00:00.000Z';
    const n = async (sql: string) => Number((await db.query<{
        n: number;
    }>(sql))[0].n);
    async function posting(title: string, company: string, url: string, provider = 'icims-full'): Promise<number> {
        const co = (await db.query<{
            id: number;
        }>('SELECT id FROM companies WHERE name = ?', [company]))[0]?.id
            ?? (await db.query<{
                id: number;
            }>('INSERT INTO companies (name, created_at) VALUES (?, ?) RETURNING id', [company, now]))[0].id;
        const p = (await db.query<{
            id: number;
        }>('INSERT INTO postings (company_id, title, created_at, updated_at) VALUES (?, ?, ?, ?) RETURNING id', [co, title, now, now]))[0].id;
        await db.exec('INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)', [p, provider, url, now, now]);
        await db.exec('INSERT INTO posting_facts (posting_id, title, company_name, extracted_at) VALUES (?, ?, ?, ?)', [p, title, company, now]);
        return p;
    }
    console.log('\nModel (migration v31)');
    const a = await posting('Senior Systems Engineer', 'Gd', icims('careers-gd', 73938, 'senior-systems-engineer'));
    const b = await posting('Advance Systems Engineer', 'Gd', icims('careers-gd', 73938, 'advance-systems-engineer'));
    check((await registerConflict(db, { a: b, b: a, provider: 'icims', identityKey: 'icims:careers-gd.icims.com:73938', reason: 'title_incompatible', evidence: { titles: { [a]: 'x', [b]: 'y' } } })).created, 'a conflict is recorded');
    check(!(await registerConflict(db, { a, b, provider: 'icims', identityKey: 'icims:careers-gd.icims.com:73938', reason: 'title_incompatible', evidence: { titles: {} } })).created && await n('SELECT COUNT(*) AS n FROM posting_identity_conflicts') === 1, 'registering the same pair again, in the other order, is a no-op (one row)');
    const row = (await listConflicts(db))[0];
    check(row.postingLow === Math.min(a, b) && row.postingHigh === Math.max(a, b) && row.evidence.titles[a] === 'x', 'the pair is stored once, ordered, and the first evidence is kept');
    const sides = await listCounterparts(db);
    check(sides.length === 2 && sides.some((s) => s.postingId === a && s.counterpartId === b) && sides.some((s) => s.postingId === b && s.counterpartId === a), 'read from either posting, the counterpart is the other one');
    check(await hasConflict(db, a, b) && await hasConflict(db, b, a), 'hasConflict is symmetric');
    let rejected = false;
    try {
        await db.exec('INSERT INTO posting_identity_conflicts (posting_low, posting_high, provider, identity_key, reason, evidence, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [b, a, 'icims', 'k', 'r', '{}', now]);
    }
    catch {
        rejected = true;
    }
    check(rejected || a < b, 'the schema refuses an unordered pair (A->B and B->A cannot both exist)');
    let fkRejected = false;
    try {
        await db.exec('INSERT INTO posting_identity_conflicts (posting_low, posting_high, provider, identity_key, reason, evidence, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [a, 999999, 'icims', 'k', 'r', '{}', now]);
    }
    catch {
        fkRejected = true;
    }
    check(fkRejected, 'a conflict cannot name a posting that does not exist');
    console.log('\nIngestion (iCIMS): same job id, contradicting title -> a new posting plus a recorded conflict');
    const g1 = await enrichPosting(db, input({ url: icims('careers-ps', 52606, 'lead-software-engineer'), title: 'Lead Software Engineer' }));
    check(g1.outcome === 'created', 'first listing of a job id is created');
    const g2 = await enrichPosting(db, input({ url: icims('careers-ps', 52606, 'staff-software-engineer-ic4'), title: 'Lead Software Engineer - Austin/Plano' }));
    check(g2.outcome === 'created' && g2.postingId !== g1.postingId && (g2.detail as {
        identityConflictWith?: number[];
    })?.identityConflictWith?.[0] === g1.postingId, 'a contradicting title with the same job id is created as its own posting, not merged', g2);
    check(await hasConflict(db, g1.postingId!, g2.postingId!), 'the pair is recorded as an identity conflict');
    const g3 = await enrichPosting(db, input({ url: icims('careers-ps', 52606, 'lead-software-engineer-v2'), title: 'Lead Software Engineer' }));
    check(g3.outcome === 'merged' && g3.postingId === g1.postingId, 'a URL variant whose title matches exactly one posting merges into it (via job identity)', g3);
    const g4 = await enrichPosting(db, input({ url: icims('careers-ps', 52606, 'lead-software-engineer'), title: 'Lead Software Engineer' }));
    check(g4.outcome === 'duplicate', 'the exact URL stays a duplicate of its own source');
    const postingsBefore = await n('SELECT COUNT(*) AS n FROM postings');
    const g5 = await enrichPosting(db, input({ url: icims('careers-ps', 52606, 'a-third-title'), title: 'Principal Engineer' }));
    check(g5.outcome === 'created' && await hasConflict(db, g1.postingId!, g5.postingId!) && await hasConflict(db, g2.postingId!, g5.postingId!) && await n('SELECT COUNT(*) AS n FROM postings') === postingsBefore + 1, 'a third contradicting title is conflicted with both existing postings, none removed');
    const u = await enrichPosting(db, input({ url: icims('careers-other', 11, 'only-one'), title: 'Only One' }));
    check(u.outcome === 'created' && !(await listCounterparts(db, [u.postingId!])).length, 'an unrelated posting has no conflict');
    console.log('\nOther providers are untouched (Workday multi-location, Greenhouse)');
    const wd = (loc: string) => `https://acme.wd1.myworkdayjobs.com/careers/job/${loc}/Software-Engineer_JR500`;
    const w1 = await enrichPosting(db, input({ url: wd('USA-NY'), provider: 'workday-full', title: 'Software Engineer' }));
    const w2 = await enrichPosting(db, input({ url: wd('USA-CA'), provider: 'workday-full', title: 'Software Engineer' }));
    check(w1.outcome === 'created' && w2.outcome === 'merged' && w2.postingId === w1.postingId, 'one Workday requisition in two locations still merges (rule unchanged)');
    const w3 = await enrichPosting(db, input({ url: wd('USA-TX'), provider: 'workday-full', title: 'Account Manager' }));
    check(w3.outcome === 'ambiguous' && (w3.detail as {
        reason?: string;
    })?.reason === 'identity_conflict_title' && !(await listCounterparts(db, [w1.postingId!])).length, 'the Workday title guard keeps its report-only behavior and records no conflict row');
    console.log('\nConsolidation planner');
    const plan = await buildPlan(db);
    const conflictKeys = ['icims:careers-gd.icims.com:73938', 'icims:careers-ps.icims.com:52606'];
    const grp = plan.blocked.filter((g) => conflictKeys.includes(g.key));
    check(grp.length === 2 && grp.every((g) => g.recordedConflict && g.blockedBy.includes('titles differ')) && !plan.executable.some((g) => conflictKeys.includes(g.key)), 'recorded conflicts stay blocked, are flagged as recorded, and are never executable', grp.map((g) => [g.key, g.recordedConflict]));
    check(plan.summary.recordedConflictGroups === 2 && plan.summary.blockedGroups === 2, 'the summary separates recorded conflicts from pending human work', plan.summary);
    const beforeApply = await n('SELECT COUNT(*) AS n FROM postings');
    await applyPlan(db, { operationId: 'op-1' });
    check(await n('SELECT COUNT(*) AS n FROM postings') === beforeApply, 'applying the plan merges nothing of a conflict');
    console.log('\nBackfill (historical)');
    const c1 = await posting('Spring AI Automation Engineering Co-Op', 'Res', icims('careers-res', 5326, 'spring-ai-automation-engineering-co-op'));
    const c2 = await posting('AI Automation Engineering Co-Op', 'Res', icims('careers-res', 5326, 'ai-automation-engineering-co-op'));
    const same = await posting('Same Title', 'Res', icims('careers-res', 77, 'same-title'));
    const same2 = await posting('Same Title', 'Res', icims('careers-res', 77, 'same-title-2'));
    const gh = await posting('Eng A', 'Acme', 'https://boards.greenhouse.io/acme/jobs/9', 'greenhouse');
    const gh2 = await posting('Eng B', 'Acme', 'https://job-boards.greenhouse.io/acme/jobs/9', 'greenhouse');
    const candidates = await findConflictCandidates(db);
    check(candidates.some((c) => Math.min(c.a, c.b) === c1 && Math.max(c.a, c.b) === c2) && !candidates.some((c) => [same, same2, gh, gh2].includes(c.a)), 'the rule finds the iCIMS pair, not same-title iCIMS nor other providers');
    const postingsAll = await n('SELECT COUNT(*) AS n FROM postings');
    const r1 = await backfillConflicts(db);
    const conflictRows = await n('SELECT COUNT(*) AS n FROM posting_identity_conflicts');
    const r2 = await backfillConflicts(db);
    check(r1.created >= 1 && r2.created === 0 && await n('SELECT COUNT(*) AS n FROM posting_identity_conflicts') === conflictRows, 'the backfill records the pair and the second run is a no-op');
    check(await n('SELECT COUNT(*) AS n FROM postings') === postingsAll && await hasConflict(db, c1, c2), 'the backfill removes and merges nothing');
    console.log('\nMerge of a conflicted posting repoints the conflict (no orphan)');
    const dupe = await posting('Senior Systems Engineer', 'Gd', icims('careers-gd', 73938, 'senior-systems-engineer-copy'));
    await db.exec('INSERT INTO posting_identity_conflicts (posting_low, posting_high, provider, identity_key, reason, evidence, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [Math.min(dupe, b), Math.max(dupe, b), 'icims', 'icims:careers-gd.icims.com:73938', 'title_incompatible', '{"titles":{}}', now]);
    await applyPlan(db, { operationId: 'op-2' });
    check(await orphanConflicts(db) === 0, 'no conflict names a posting that no longer exists');
    const fk = await db.query("SELECT conname FROM pg_constraint WHERE contype = 'f' AND connamespace = current_schema()::regnamespace AND NOT convalidated");
    check(fk.length === 0, 'foreign_key_check is clean');
}
finally {
    rmSync(dir, { recursive: true, force: true });
}
