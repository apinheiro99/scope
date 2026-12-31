// tests/opportunity-ranking-read-model.test.ts — Taiga Story #195 (Task #224/#225): the ranking stage writes
// posting_matches, the read model + GET /ranking serve it, and the three agree. Isolated temp PostgreSQL via
// SCOPE_DB (never the operational PostgreSQL test database). Real inserts into the migrated schema.
import { pass, fail, createSandbox, ROOT } from './helpers.mjs';
import { pathToFileURL } from 'url';
import { join } from 'path';

const envBefore: Record<string, string | undefined> = Object.fromEntries(['SCOPE_DB'].map((k) => [k, process.env[k]]));
const restoreEnv = () => { for (const [k, v] of Object.entries(envBefore)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
const sandbox = createSandbox('ranking-read-model-test-');
process.env.SCOPE_DB = join(sandbox, 'scope-test.db');

const imp = (p: string) => import(pathToFileURL(join(ROOT, p)).href);
const { buildServer } = await imp('src/observability-api/server.ts');
const { getDriver, resetDbForTests } = await imp('src/observability-api/db.ts');
const { runRanking, readCandidateLocation } = await imp('src/opportunity-ranking.ts');
const { SCORABLE_SQL } = await imp('src/resume-match/match-store.ts');
const { ResumeStore } = await imp('src/resume-match/resume-store.ts');
const { computeRankScore } = await imp('src/ranking-policy.ts');
const { DbDriver } = await imp('src/db/driver.ts');
const { listRankingAsync, getRankingSummaryAsync } = await imp('src/lib/read/ranking.ts');
resetDbForTests();
const app = buildServer();
const dbPath = process.env.SCOPE_DB as string;

const check = (ok: boolean, msg: string, detail?: unknown) =>
  ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
const get = async (url: string) => {
  const res = await app.inject({ method: 'GET', url });
  return { code: res.statusCode, body: res.json() };
};

const HOME = { city: null, country: 'United States' };

try {
  const db = getDriver();
  const now = '2026-10-01T00:00:00.000Z';
  await db.exec(`INSERT INTO companies (id, name, created_at) VALUES (1, 'Acme', '${now}')`);
  const mk = async (id: number, title: string, url: string, desc: string | null, withFacts = true) => {
    await db.exec(`INSERT INTO postings (id, company_id, title, created_at, updated_at) VALUES (?, 1, ?, ?, ?)`, [id, title, now, now]);
    await db.exec(`INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (?, 'test', ?, ?, ?)`, [id, url, now, now]);
    // The ranking pool reads ELIGIBLE_SQL (= isReleased): a ranked posting is verified.
    await db.exec(`INSERT INTO liveness_events (posting_id, result, code, checked_at) VALUES (?, 'active', 'retrieval_verified', ?)`, [id, now]);
    if (withFacts) {
      await db.exec(`INSERT INTO posting_facts (posting_id, title, company_name, location, description, extracted_at) VALUES (?, ?, 'Acme', 'Remote US', ?, ?)`, [id, title, desc, now]);
    }
  };
  // 1 and 2 are distinct postings that differ ONLY by gh_jid (Issue #243); 3 has no facts; none depends on the queue state.
  await mk(1, 'Senior Backend Engineer', 'https://acme.com/careers/job?gh_jid=111', 'python backend services, docker, sql, kafka');
  await mk(2, 'Senior Backend Engineer', 'https://acme.com/careers/job?gh_jid=222', 'python backend services, docker, sql, kafka');
  await mk(3, 'Orphan', 'https://acme.com/careers/job?gh_jid=333', null, false);
  await mk(4, 'Staff Research Engineer', 'https://acme.com/careers/job?gh_jid=444', 'applied research ml, docker, sql, simulation');
  // the tracker applied to gh_jid=111 only
  await db.exec(`INSERT INTO applications (id, pos, date, company, role, status, url) VALUES (1, 1, '2026-09-30', 'Acme', 'Senior Backend Engineer', 'Applied', ?)`,
    ['https://acme.com/careers/job?gh_jid=111']);

  let missing = '';
  try { readCandidateLocation(join(sandbox, 'no-profile.yml')); } catch (e) { missing = (e as Error).message; }
  check(missing.startsWith('profile not found'), 'a missing profile file fails loudly instead of ranking with defaults', missing);

  // before any run: nothing is scored, the reasons are explicit
  {
    const s = await get('/ranking/summary');
    check(s.body.status === 'ok' && s.body.data.scored === 0 && s.body.data.noScoreReasons.not_scored_yet === 3 && s.body.data.noScoreReasons.no_facts_text === 1,
      'before a run every posting is unscored with a reason (3 not_scored_yet, 1 no_facts_text)', s.body);
  }

  const driver = new DbDriver(dbPath);
  let refused = '';
  try { await runRanking(driver, HOME); } catch (e) { refused = (e as Error).message; }
  check(refused.startsWith('there is no active resume'), 'without a resume the run fails loudly instead of scoring nothing', refused);

  const resumes = new ResumeStore(driver);
  const backend = await resumes.create('Backend', '**Senior Backend Engineer**\nPython, SQL, Docker');
  const r1 = await runRanking(driver, HOME);
  check(r1.scored === 3 && r1.notEnoughData === 0, 'first run: the 3 postings with facts text are scored', r1);
  const stored = () => db.query<any>('SELECT * FROM posting_matches ORDER BY resume_version_id, posting_id');
  const first = await stored();
  const r2 = await runRanking(driver, HOME);
  check(r2.scored === 0 && JSON.stringify(await stored()) === JSON.stringify(first), 'a rerun with nothing new writes nothing', r2);

  // new facts rescore only that posting; until then its match is shown as stale
  await db.exec(`INSERT INTO posting_facts (posting_id, title, company_name, location, description, extracted_at) VALUES (4, 'Staff Research Engineer', 'Acme', 'Remote US', 'applied research ml and python, docker, sql', '2026-10-02T00:00:00.000Z')`);
  const stale = (await listRankingAsync(db)).items.filter((i: any) => i.stale).map((i: any) => i.postingId);
  check(JSON.stringify(stale) === '[4]', 'a posting with newer facts is reported as stale', stale);
  check((await runRanking(driver, HOME)).scored === 1, 'new facts for one posting rescore only that posting');

  // another resume: its own scores, and switching back to a scored resume needs no run
  const percentOf = async (id: number) => (await listRankingAsync(db)).items.find((i: any) => i.postingId === id).matchPercent;
  const asBackend = await percentOf(1);
  const research = await resumes.create('Research', '**Staff Research Engineer**\nMachine learning, simulation');
  await resumes.activate(research.id);
  check((await getRankingSummaryAsync(db)).noScoreReasons.not_scored_yet === 3, 'a resume that was never scored shows no percentage of another resume');
  await runRanking(driver, HOME);
  const asResearch = await percentOf(1);
  check(asResearch < asBackend, 'the active resume decides the percentage', { asBackend, asResearch });
  await resumes.activate(backend.id);
  check(await percentOf(1) === asBackend, 'switching back shows the stored percentage at once');

  // an edit is a new version: it is scored again, the other resume keeps its rows
  await resumes.saveContent(backend.id, '**Senior Backend Engineer**\nPython, SQL, Docker, Kafka');
  check((await runRanking(driver, HOME)).scored === 3 && (await percentOf(1)) > asBackend, 'a resume with one more matching skill raises the match');
  await driver.close();

  // calculation vs read model: rank score equals computeRankScore on the persisted fit
  const page = await listRankingAsync(db, { sort: 'rank', limit: 50 });
  const byId = new Map(page.items.map((i: any) => [i.postingId, i]));
  const p1 = byId.get(1) as any, p2 = byId.get(2) as any, p3 = byId.get(3) as any;
  check(p2.rankScore === computeRankScore(p2.matchPercent, null, 'not_applied'), 'read model rank score == computeRankScore of the stored percentage');
  // Issue #243: the application on gh_jid=111 must NOT leak to gh_jid=222
  check(p1.applicationStatus === 'Applied' && p2.applicationStatus === 'not_applied',
    'application status is matched by identity: gh_jid=111 Applied, gh_jid=222 not_applied (Issue #243)', { p1: p1.applicationStatus, p2: p2.applicationStatus });
  check(p1.rankScore !== null && p2.rankScore !== null && p1.rankScore < p2.rankScore, 'the applied posting is deprioritised below its twin but stays ranked');
  check(p3.scored === false && p3.noScoreReason === 'no_facts_text' && p3.rankScore === null, 'a posting without facts is listed with reason no_facts_text');
  check(page.items[page.items.length - 1].postingId === 3, 'unscored postings sort last in rank order');
  check(page.total === 4, 'all 4 postings are served (pool is not tied to the queue state)', page.total);

  // Task #875 / Issue #820: the read model serves ONLY the canonically eligible postings (ELIGIBLE_SQL, same as the writer).
  // A posting scored while eligible disappears from list and summary when it becomes expired / mismatch / held, its score history
  // survives, and it reappears when eligibility is restored.
  {
    const ids = async () => (await listRankingAsync(db, { limit: 500 })).items.map((i: any) => i.postingId).sort();
    const counts = async () => ({
      scores: Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM posting_matches'))[0].n),
      runs: Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM scoring_runs'))[0].n),
    });
    const base = await counts();
    const sumFor = () => getRankingSummaryAsync(db);
    const baseIds = await ids(); const baseSummary = await sumFor();
    check(JSON.stringify(baseIds) === '[1,2,3,4]' && baseSummary.postings === 4 && baseSummary.scored === 3, 'baseline: 4 eligible postings, 3 scored');
    const cases: [string, () => Promise<void>, () => Promise<void>][] = [
      ['expired liveness',
        () => db.exec(`INSERT INTO job_liveness (posting_id, result, code, reason, checked_at) VALUES (2, 'expired', 'http_gone', 'HTTP 404', ?)`, [now]),
        () => db.exec('DELETE FROM job_liveness WHERE posting_id = 2')],
      ['mismatch retrieval retry',
        () => db.exec(`INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, first_attempt_at, created_at, updated_at) VALUES (2, 'test', 'mismatch', 'identity_mismatch', ?, ?, ?)`, [now, now, now]),
        () => db.exec('DELETE FROM retrieval_retries WHERE posting_id = 2')],
      ['open pending retry',
        () => db.exec(`INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, first_attempt_at, next_retry_at, created_at, updated_at) VALUES (2, 'test', 'pending', 'transient', ?, ?, ?, ?)`, [now, now, now, now]),
        () => db.exec('DELETE FROM retrieval_retries WHERE posting_id = 2')],
      ['onboarding hold',
        () => db.exec(`UPDATE postings SET onboarding_hold = 'lane_unproven' WHERE id = 2`),
        () => db.exec('UPDATE postings SET onboarding_hold = NULL WHERE id = 2')],
    ];
    for (const [name, make, restore] of cases) {
      await make();
      const hidden = await ids();
      const summary = await sumFor();
      const scoredOnly = await listRankingAsync(db, { scored: true });
      check(JSON.stringify(hidden) === '[1,3,4]' && summary.postings === 3 && summary.scored === 2 && scoredOnly.total === 2,
        `${name}: the scored posting leaves the list and the summary`, { hidden, s: summary });
      const c = await counts();
      check(c.scores === base.scores && c.runs === base.runs, `${name}: posting_matches and scoring_runs are untouched`, { base, c });
      await restore();
      const backPage = await listRankingAsync(db, { limit: 500 });
      const back = backPage.items.find((i: any) => i.postingId === 2) as any;
      const restoredIds = await ids(); const restoredSummary = await sumFor();
      check(JSON.stringify(restoredIds) === '[1,2,3,4]' && back?.scored === true && restoredSummary.scored === 3, `${name}: restoring eligibility shows the persisted score again`);
    }
    // a posting that was never verified is not rankable either (ELIGIBLE_SQL requires verification evidence)
    await db.exec('DELETE FROM liveness_events WHERE posting_id = 4');
    check(JSON.stringify(await ids()) === '[1,2,3]', 'a posting without a verification event is not served');
    await db.exec(`INSERT INTO liveness_events (posting_id, result, code, checked_at) VALUES (4, 'active', 'retrieval_verified', ?)`, [now]);
    // parity with the writer: the served ids equal the writer pool ids
    const pool = new DbDriver(dbPath);
    const poolIds = (await pool.query<{ posting_id: number }>(`SELECT p.id AS posting_id ${SCORABLE_SQL}`)).map((r) => r.posting_id).sort();
    await pool.close();
    const servedIds = (await listRankingAsync(db, { limit: 500 })).items.filter((i: any) => i.noScoreReason !== 'no_facts_text').map((i: any) => i.postingId).sort(); check(JSON.stringify(poolIds) === JSON.stringify(servedIds), 'served postings with text == postings the writer scores', { poolIds, served: servedIds });
  }
  check((await db.query<any>('SELECT status FROM applications')).every((a) => a.status === 'Applied'), 'applications table is unchanged by ranking');

  // API == read model
  {
    const api = await get('/ranking?limit=2&sort=rank');
    const direct = await listRankingAsync(db, { sort: 'rank', limit: 2 });
    check(api.body.status === 'ok' && JSON.stringify(api.body.data) === JSON.stringify(direct), 'GET /ranking == read model (page of 2)');
    const un = await get('/ranking?scored=false');
    check(un.body.data.total === 1 && un.body.data.items[0].noScoreReason === 'no_facts_text', 'GET /ranking?scored=false lists only the unscored with their reason', un.body);
    const strong = await get('/ranking?minPercent=101');
    check(strong.code === 400, 'GET /ranking rejects a percentage above 100');
    const match = await get('/ranking/1');
    check(match.body.data.percent === p1.matchPercent && match.body.data.explanation.matched.length > 0, 'GET /ranking/:id explains the stored match', match.body);
    const bad = await get('/ranking?sort=nope');
    check(bad.code === 400 && bad.body.status === 'error', 'GET /ranking rejects an unknown sort with 400');
    const sum = await get('/ranking/summary');
    const direct2 = await getRankingSummaryAsync(db);
    check(sum.body.status === 'ok' && JSON.stringify(sum.body.data) === JSON.stringify(direct2) && sum.body.data.scored === 3 && sum.body.data.unscored === 1 && sum.body.data.lastScoredAt,
      'GET /ranking/summary == read model: 3 scored, 1 unscored, freshness present', sum.body);
  }
} finally {
  await app.close();
  restoreEnv();
}
