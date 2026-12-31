// tests/onboarding-api.test.ts — Taiga SCOPE Story #611 / Task #637 (Epic #608): the minimal Onboarding visibility through the
// real Observability API on an isolated temp PostgreSQL. Provider/board scopes, state, held count and eligible-vs-held totals.
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';
import { pathToFileURL } from 'url';
import { join } from 'path';

const sandbox = createSandbox('onboarding-api-');
const dbPath = join(sandbox, 'scope-test.db');
const prevDb = process.env.SCOPE_DB;
process.env.SCOPE_DB = dbPath;

const mod = (rel: string) => import(pathToFileURL(join(ROOT, rel)).href);
const { DbDriver } = await mod('src/db/driver.ts');
const { enrichPosting } = await mod('src/posting-enrichment.ts');
const { releasePosting } = await mod('src/onboarding-eligibility-store.ts');
const { setOnboardingState } = await mod('tests/support/lane-state-fixture.ts');

const check = (ok: boolean, msg: string, detail?: unknown) => (ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };

try {
  // Seed through the real write path, then hand the file to the API.
  const db = new DbDriver(dbPath);
  const add = (url: string, company: string, title: string, provider = 'greenhouse-api') =>
    enrichPosting(db, { origin: 'ats', url, provider, company, title, snapshot: snap });
  const a = await add('https://boards.greenhouse.io/acme/jobs/1', 'Acme', 'Backend Engineer');
  await add('https://boards.greenhouse.io/acme/jobs/2', 'Acme', 'Data Engineer');
  await add('https://pending.example.org/jobs/9', 'Beta', 'SRE', 'x');
  await setOnboardingState(db, { provider: 'greenhouse-api', board: 'acme' }, 'canary', { reason: 'rung 3 clean' });
  await releasePosting(db, a.postingId!);
  await db.close();

  const { buildServer } = await mod('src/observability-api/server.ts');
  const { resetDbForTests } = await mod('src/observability-api/db.ts');
  resetDbForTests();
  const app = buildServer();
  const res = await app.inject({ method: 'GET', url: '/onboarding' });
  const body = res.json();
  const scopes = body.data.scopes as { provider: string; board: string | null; state: string; recorded: boolean; heldPostings: number; reason: string | null }[];

  check(res.statusCode === 200 && body.status === 'ok', 'GET /onboarding answers 200');
  check(body.data.totals.held === 1 && body.data.totals.eligible === 2 && body.data.totals.byReason.provider_pending === 1,
    'totals distinguish unknown held work from compiled-Adapter eligible work', body.data.totals);
  const board = scopes.find((s) => s.provider === 'greenhouse-api' && s.board === 'acme');
  check(!!board && board.state === 'canary' && board.recorded && board.reason === 'rung 3 clean' && board.heldPostings === 0,
    'board evidence remains visible but compiled-Adapter postings are not held by it', board);
  const pending = scopes.find((s) => s.provider === 'pending.example.org');
  check(!!pending && pending.state === 'pending' && !pending.recorded && pending.heldPostings === 1, 'an unknown provider with held postings is pending by omission', pending);
  check(scopes.reduce((n, s) => n + s.heldPostings, 0) === body.data.totals.held, 'scope held counts reconcile to the held total');
  const ids = (await (async () => { const d = new DbDriver(dbPath); const r = await d.query('SELECT id FROM postings ORDER BY id LIMIT 1'); await d.close(); return r; })()) as { id: number }[];
  const re1 = await app.inject({ method: 'POST', url: '/retrieval-retry/rechecks', payload: { postingId: ids[0].id, condition: 'title_mismatch' } });
  const re2 = await app.inject({ method: 'POST', url: '/retrieval-retry/rechecks', payload: { postingId: ids[0].id, condition: 'title_mismatch' } });
  check(re1.statusCode === 201 && re2.statusCode === 200 && re1.json().data.case.id === re2.json().data.case.id, 'POST /retrieval-retry/rechecks opens one case and reuses it on a repeated click');
  check((await app.inject({ method: 'POST', url: '/retrieval-retry/rechecks', payload: { postingId: 'x' } })).statusCode === 400, 'a bad postingId is a 400');
  const listed = (await app.inject({ method: 'GET', url: '/retrieval-retry/rechecks' })).json();
  check(listed.status === 'ok' && listed.data.cases.length === 1 && listed.data.cases[0].status !== 'done', 'GET /retrieval-retry/rechecks lists the open case with its state');
  check((await app.inject({ method: 'GET', url: '/onboarding/reevaluations' })).statusCode === 404, 'GET /onboarding/reevaluations is gone (the case list moved to the Retrieval domain, Task #786)');
  check((await app.inject({ method: 'GET', url: '/onboarding/runs' })).statusCode === 404, 'GET /onboarding/runs is gone (Onboarding Runs product removed in Task #786)');
  check((await app.inject({ method: 'GET', url: '/retrieval-retry/lanes' })).statusCode === 404, 'GET /retrieval-retry/lanes is gone (legacy per-lane throttle telemetry removed in Task #786)');
  // ---- governed run action (PO decision via GPT): refused for a site the catalog does not know; one step in the background ----
  const { ensureLane } = await mod('src/lane-strategy-catalog.ts');
  const { setRunActionTestHooks } = await mod('src/onboarding-run-action.ts');
  const refused = await app.inject({ method: 'POST', url: '/onboarding/run', payload: { provider: 'never-seen.example.org' } });
  check(refused.statusCode === 409 && refused.json().reason === 'unknown_lane', 'run is refused for a lane the Catalog does not know');
  check((await app.inject({ method: 'POST', url: '/onboarding/run', payload: {} })).statusCode === 400, 'run without a provider is a 400');
  const adb = new DbDriver(dbPath);
  await ensureLane(adb, 'pending.example.org');
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => { release = r; });
  const calls: number[][] = [];
  let settled: unknown = null;
  let resolveSettled: () => void = () => undefined;
  const settledDone = new Promise<void>((resolve) => { resolveSettled = resolve; });
  setRunActionTestHooks({
    execute: async ({ postingIds }: { postingIds: number[] }) => { calls.push(postingIds); await gate; },
    settled: (_p: string, o: unknown) => { settled = o; resolveSettled(); },
  });
  const ok202 = await app.inject({ method: 'POST', url: '/onboarding/run', payload: { provider: 'pending.example.org' } });
  check(ok202.statusCode === 202 && ok202.json().data.accepted === true, 'a known lane accepts one step (202, runs in the background)');
  await new Promise((r) => setTimeout(r, 150));
  const busy = await app.inject({ method: 'POST', url: '/onboarding/run', payload: { provider: 'pending.example.org' } });
  check(busy.statusCode === 200 && busy.json().data.busy === true && busy.json().data.accepted === false, 'a second request while the step runs is reported busy, not started twice');
  release();
  await Promise.race([
    settledDone,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('onboarding run did not settle within 5s')), 5_000)),
  ]);
  const { getDriver } = await mod('src/observability-api/db.ts');
  const stepRows = await getDriver().query<{ seq: number }>("SELECT s.seq FROM lane_discovery_runs r JOIN lane_discovery_run_steps s ON s.run_id = r.id WHERE r.provider = 'pending.example.org'");
  check(calls.length === 1 && settled !== null && stepRows.length === 1, 'the step executed through the executor once and its checkpoint is persisted in lane_discovery_runs/steps');
  const ov = (await app.inject({ method: 'GET', url: '/onboarding' })).json().data;
  check(ov.policy.entryGateEnabled === true, 'GET /onboarding exposes the entry gate state');
  // Task #666: pool read model.
  const pool = (await app.inject({ method: 'GET', url: '/onboarding/pool' })).json();
  check(pool.status === 'ok' && pool.data.classes.execution && pool.data.classes.discovery && pool.data.classes.heavy && pool.data.classes.retry && Array.isArray(pool.data.active), 'GET /onboarding/pool exposes four specialized worker classes, and active claims');
  await adb.close();
  setRunActionTestHooks({ execute: null, settled: null });
  await app.close();
} finally {
  if (prevDb === undefined) delete process.env.SCOPE_DB; else process.env.SCOPE_DB = prevDb;
  releaseSandbox(sandbox);
}
