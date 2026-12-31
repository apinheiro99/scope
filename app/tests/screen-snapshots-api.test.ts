// tests/screen-snapshots-api.test.ts — Story #880 / Task #881: the backend owns ONE coherent snapshot per operational screen.
// Thresholds are proven with an injected clock (no sleeping); the route is exercised on an isolated temp DB (STD-0004).
import fs from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, ROOT } from './helpers.mjs';

const sandbox = createSandbox('screen-snapshots-api-test-');
const envBefore = { db: process.env.SCOPE_DB, dir: process.env.SCOPE_BACKUP_DIR, logDir: process.env.SCOPE_LOG_DIR, logStdout: process.env.SCOPE_LOG_STDOUT };
process.env.SCOPE_DB = join(sandbox, 'scope-test.db');
process.env.SCOPE_BACKUP_DIR = join(sandbox, 'backups');
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');
process.env.SCOPE_LOG_STDOUT = '0';

const imp = (p: string) => import(pathToFileURL(join(ROOT, p)).href);
const { buildServer } = await imp('src/observability-api/server.ts');
const { getDriver, resetDbForTests } = await imp('src/observability-api/db.ts');
const { classifySnapshotDuration, runScreenSnapshot, SnapshotBuildError, SNAPSHOT_CADENCE_MS } = await imp('src/observability-api/screen-snapshot.ts');
const { SCREENS } = await imp('src/observability-api/screens/index.ts');

const check = (ok: boolean, msg: string, detail?: unknown) =>
  ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);

resetDbForTests();
const db = getDriver();
const app = buildServer();

try {
  // ---- cadence thresholds: one cadence = degraded, two = warning, never by sleeping ----
  check(SNAPSHOT_CADENCE_MS === 15_000, 'the snapshot cadence is the 15 s site cadence');
  check(classifySnapshotDuration(15_000) === 'normal' && classifySnapshotDuration(15_001) === 'degraded', 'above one cadence is degraded');
  check(classifySnapshotDuration(30_000) === 'degraded' && classifySnapshotDuration(30_001) === 'warning', 'above two cadences is warning');

  const lines: { event: string; level: string; msg: string; extra: any }[] = [];
  const log = (event: string, level: string, msg: string, extra: any) => { lines.push({ event, level, msg, extra }); };
  const clockAt = (...ticks: number[]) => { let i = 0; return { nowMs: () => ticks[Math.min(i++, ticks.length - 1)], stamp: (ms: number) => `T${ms}` }; };

  for (const [ms, threshold, level] of [[40, 'normal', 'DEBUG'], [16_000, 'degraded', 'INFO'], [31_000, 'warning', 'WARN']] as const) {
    lines.length = 0;
    const env = await runScreenSnapshot('health', async () => ({ ok: true }), { clock: clockAt(1000, 1000 + ms), log });
    const l = lines[0];
    check(env.durationMs === ms && env.threshold === threshold && l?.level === level && l.extra.metadata.screen === 'health' && l.extra.metadata.outcome === 'ok' && l.extra.metadata.durationMs === ms && l.extra.metadata.threshold === threshold,
      `a ${ms} ms build is ${threshold}: one ${level} line with screen, outcome, durationMs, threshold`, { env, l });
  }
  lines.length = 0;
  let thrown: unknown = null;
  try { await runScreenSnapshot('health', async () => { throw new Error('boom'); }, { clock: clockAt(0, 5), log }); } catch (e) { thrown = e; }
  check(thrown instanceof SnapshotBuildError && lines[0]?.level === 'ERROR' && lines[0].extra.metadata.outcome === 'failed', 'a failed build is explicit and logged as failed');

  // ---- the route: every operational screen answers one complete snapshot ----
  const get = async (url: string) => { const r = await app.inject({ method: 'GET', url }); return { code: r.statusCode, body: r.json() }; };
  for (const screen of SCREENS) {
    const { code, body } = await get(`/screens/${screen}`);
    const e = body.data;
    check(code === 200 && body.status === 'ok' && e.screen === screen && typeof e.generatedAt === 'string' && /[+-]\d\d:\d\d$/.test(e.generatedAt) && typeof e.durationMs === 'number' && e.threshold === 'normal' && typeof e.view === 'object',
      `GET /screens/${screen} answers one snapshot with a server-stamped offset, durationMs and threshold`, body.reason ?? e?.generatedAt);
  }

  // ---- Dashboard/Health compose from the SAME schedulers + rank-runs reads, with the canonical derivations ----
  {
    const sched = (await get('/schedulers')).body, rank = (await get('/rank-runs')).body;
    const dash = (await get('/screens/dashboard')).body.data.view;
    const health = (await get('/screens/health')).body.data.view;
    // Oracle independent of the implementation (no import of the rules under test): the two screens carry the SAME systems, the
    // overview counts add up to the cards of Health, every scheduler's enabled flag from /schedulers is the system's `disabled` negation, and the
    // issues list is the one Health shows.
    check(JSON.stringify(dash.systems) === JSON.stringify(health.systems) && dash.systems.length > 0, 'Dashboard and Health carry the same monitored systems from one derivation');
    const c = dash.overview.counts;
    const parts = health.pipelineComponents.data;
    const cards = dash.systems.length + parts.components.filter((x: any) => !x.schedulerKey).length + parts.infrastructure.length;
    check(c.critical + c.attention + c.unknown + c.healthy + c.disabled === cards, 'the overview counts every Health card once', { c, cards });
    check(JSON.stringify(dash.overview) === JSON.stringify(health.overview), 'Dashboard and Health show the same verdict');
    const notEnabled = sched.data.schedulers.filter((x: any) => !x.configured.enabled).length;
    check(dash.systems.filter((x: any) => x.disabled).length === notEnabled, 'the systems marked disabled are exactly the schedulers the canonical /schedulers read reports as not enabled', { notEnabled });
    check(Array.isArray(health.issues) && health.issues.every((i: any) => typeof i.id === 'string' && typeof i.severity === 'string'), 'Health carries the canonical issues list');
    check(typeof dash.nextAction?.id === 'string' && typeof dash.summary.awaitingDecision === 'number' && 'followUpsDue' in dash.summary && 'freshMatches' in dash.summary, 'the backend owns the next action and the Today counters');
    check(health.pipelineComponents.status === 'ok' && Array.isArray(health.pipelineComponents.data.components ?? health.pipelineComponents.data), 'Health carries the pipeline components in the same snapshot');
  }

  // ---- screen-driven request state is validated, never trusted ----
  check((await get('/screens/nope')).code === 404, 'an unknown screen is a 404');
  check((await get('/screens/pipeline?p=not-json')).code === 400, 'a malformed p is a 400');
  check((await get(`/screens/pipeline?p=${encodeURIComponent(JSON.stringify({ view: 'bogus' }))}`)).code === 400, 'an unknown retrieval view is a 400');
  const pv = (await get(`/screens/pipeline?p=${encodeURIComponent(JSON.stringify({ view: 'rate_limited' }))}`));
  check(pv.code === 200 && pv.body.data.view.items !== null, 'the pipeline snapshot carries the selected view items');
  check(typeof pv.body.data.view.inboxPending === 'number' && Array.isArray(pv.body.data.view.resumes?.resumes) && Array.isArray(pv.body.data.view.applications) && typeof pv.body.data.view.inboxStatus?.state === 'string', 'the pipeline snapshot carries the inbox count and state, the resumes and the tracker rows (no separate page re-render)');
  const ob = (await get(`/screens/onboarding?p=${encodeURIComponent(JSON.stringify({ execution: { limit: 1 } }))}`)).body.data.view;
  check(ob.execution.rows.length <= 1 && ob.workers && ob.discovery && ob.heavy && ob.retry && ob.laneCatalog, 'the onboarding snapshot carries workers, all four queues (with the screen limit) and the lane catalog');
  check(['execution','discovery','heavy','retry'].every((k) => ob.diagnostics?.[k] && typeof ob.diagnostics[k].reason === 'string' && typeof ob.diagnostics[k].runnable === 'number'), 'every queue has an explicit backend diagnostic reason/count; the UI never invents unexplained idle');
  {
    // Task #908: the snapshot builds the catalog from the workers/queue inputs it already read; the rows must equal the standalone route's.
    const standalone = (await get('/onboarding/lane-catalog')).body.data;
    const strip = (rows: any[]) => JSON.stringify(rows.map((r) => ({ ...r })));
    check(strip(ob.laneCatalog.rows) === strip(standalone.rows) && ob.laneCatalog.total === standalone.total, 'the snapshot catalog rows equal the standalone /onboarding/lane-catalog rows (shared inputs change no semantics)');
  }

  // ---- a generation failure is explicit: no partial success ----
  {
    await db.exec('ALTER TABLE scoring_runs RENAME TO scoring_runs_hidden');
    const r = await get('/screens/health');
    check(r.code === 500 && r.body.status === 'error' && r.body.data === undefined, 'when one reader fails the whole snapshot fails (500), it is never a mixed success', r);
    await db.exec('ALTER TABLE scoring_runs_hidden RENAME TO scoring_runs');
    check((await get('/screens/health')).code === 200, 'the next generation succeeds once the reader recovers');
  }
} finally {
  if (envBefore.db === undefined) delete process.env.SCOPE_DB; else process.env.SCOPE_DB = envBefore.db;
  if (envBefore.dir === undefined) delete process.env.SCOPE_BACKUP_DIR; else process.env.SCOPE_BACKUP_DIR = envBefore.dir;
  if (envBefore.logDir === undefined) delete process.env.SCOPE_LOG_DIR; else process.env.SCOPE_LOG_DIR = envBefore.logDir;
  if (envBefore.logStdout === undefined) delete process.env.SCOPE_LOG_STDOUT; else process.env.SCOPE_LOG_STDOUT = envBefore.logStdout;
  await app.close();
  resetDbForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
}
