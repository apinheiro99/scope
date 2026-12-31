// tests/scope-mcp-parity.test.ts — Taiga Story #530 Task #528: for the same state, every SCOPE MCP tool returns
// the same facts as the direct API call. The real Fastify API runs on an ephemeral port over an isolated temp
// PostgreSQL file; the real MCP server reads from it over HTTP. Never touches app/PostgreSQL test database or the running services.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';

const sandbox = createSandbox('scope-mcp-parity-');
const ENV_KEYS = ['SCOPE_DB', 'SCOPE_LOG_DIR', 'SCOPE_BACKUP_DIR', 'SCOPE_PRIVATE_DIR'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.SCOPE_DB = join(sandbox, 'scope-test.db');
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');
process.env.SCOPE_BACKUP_DIR = join(sandbox, 'backups');
process.env.SCOPE_PRIVATE_DIR = join(sandbox, 'private');

const load = (rel: string) => import(pathToFileURL(join(ROOT, rel)).href);
const { buildServer } = await load('src/observability-api/server.ts');
const { getDriver, resetDbForTests } = await load('src/observability-api/db.ts');
const { buildMcpHttpServer } = await load('src/scope-mcp/server.ts');
const { ROUTE_EXPOSURE } = await load('src/scope-mcp/route-exposure.ts') as typeof import('../src/scope-mcp/route-exposure.ts');
const { emptyCounters, METRICS_SCHEMA_VERSION } = await load('src/onboarding-metrics-contract.ts');
const { ResumeStore } = await load('src/resume-match/resume-store.ts') as typeof import('../src/resume-match/resume-store.ts');
resetDbForTests();

const check = (ok: boolean, okMsg: string, failMsg: string) => (ok ? pass(okMsg) : fail(failMsg));
const VOLATILE = new Set(['generatedAt', 'evaluatedAt', 'now', 'uptimeSeconds', 'checkedAt', 'startedAt', 'durationMs', 'load5', 'idleForMs']);
const strip = (v: unknown, extra: string[] = []) =>
  JSON.parse(JSON.stringify(v ?? null, (k, val) => (VOLATILE.has(k) || extra.includes(k) ? undefined : val)));
const same = (a: unknown, b: unknown, extra: string[] = []) => JSON.stringify(strip(a, extra)) === JSON.stringify(strip(b, extra));
/** Paths whose values differ, so a failure names the field instead of printing two long documents. */
const differences = (a: unknown, b: unknown, path = ''): string[] => {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b ? [] : [`${path}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`];
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].flatMap((k) => differences(x[k], y[k], `${path}.${k}`));
};

const api = buildServer();
await api.listen({ port: 0, host: '127.0.0.1' });
const apiBase = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`;
const TOKEN = 'not-a-parity-test-token-0123456789';
const mcp = buildMcpHttpServer({ host: '127.0.0.1', port: 0, apiUrl: apiBase, token: TOKEN });
await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
const mcpBase = `http://127.0.0.1:${(mcp.address() as { port: number }).port}`;

/** "METHOD /path" of every route Fastify really registered, read from its own route tree. */
const registeredRoutes = (): string[] => {
  const segments: string[] = [];
  return (api.printRoutes({ commonPrefix: false }) as string).split('\n').flatMap((line) => {
    const m = /^([│ ]*)[├└]── (\S+)(?: \(([^)]+)\))?/.exec(line);
    if (!m) return [];
    const depth = m[1].length / 4;
    segments.length = depth;
    segments[depth] = m[2];
    return (m[3] ?? '').split(', ').filter((method) => method && method !== 'HEAD').map((method) => `${method} ${segments.join('')}`);
  });
};

type ListedTool = { name: string; description: string; annotations: { readOnlyHint: boolean; destructiveHint?: boolean } };
const listTools = async (): Promise<ListedTool[]> => {
  const res = await fetch(`${mcpBase}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  return ((await res.json()) as { result: { tools: ListedTool[] } }).result.tools;
};

type Payload = { apiStatus: string; httpStatus?: number; reason?: string; data?: unknown; redacted?: string[]; page?: { total: number; returned: number; nextOffset: number | null } };
const viaMcp = async (name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; payload: Payload }> => {
  const res = await fetch(`${mcpBase}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  return { isError: body.result.isError === true, payload: JSON.parse(body.result.content[0].text) as Payload };
};
const direct = async (path: string) => {
  const res = await fetch(apiBase + path);
  return { http: res.status, body: (await res.json()) as { status: string; data?: unknown; reason?: string } };
};

const bindNamed = (sql: string, values: Record<string, unknown>) => {
  const params: unknown[] = [];
  const text = sql.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, (_m, key: string) => {
    params.push(values[key]);
    return '?';
  });
  return { text, params };
};
const execNamed = async (db: any, sql: string, values: Record<string, unknown>) => {
  const q = bindNamed(sql, values);
  await db.exec(q.text, q.params);
};
const queryNamed = async <T = Record<string, unknown>>(db: any, sql: string, values: Record<string, unknown>): Promise<T[]> => {
  const q = bindNamed(sql, values);
  return db.query<T>(q.text, q.params);
};

try {
  // ---- coverage: every API route has a decision, every decision names a real tool, and the hints match what the tool does ----
  {
    const routes = registeredRoutes().sort();
    const decided = Object.keys(ROUTE_EXPOSURE).sort();
    check(JSON.stringify(routes) === JSON.stringify(decided), `all ${routes.length} API routes are decided in route-exposure.ts`,
      `route-exposure.ts is out of step with the API\n  undecided: ${routes.filter((r) => !decided.includes(r))}\n  gone from the API: ${decided.filter((r) => !routes.includes(r))}`);
    const tools = await listTools();
    const methodsByTool = new Map<string, string[]>();
    for (const [route, exposure] of Object.entries(ROUTE_EXPOSURE)) {
      if ('tools' in exposure) for (const t of exposure.tools) methodsByTool.set(t, [...(methodsByTool.get(t) ?? []), route.split(' ')[0]]);
    }
    const [listed, promised] = [tools.map((t) => t.name).sort(), [...methodsByTool.keys()].sort()];
    check(JSON.stringify(listed) === JSON.stringify(promised), `the MCP offers exactly the ${promised.length} tools the exposure names`,
      `missing: ${promised.filter((t) => !listed.includes(t))}; unlisted in the exposure: ${listed.filter((t) => !promised.includes(t))}`);
    const wrongHint = tools.filter((t) => t.annotations.readOnlyHint !== methodsByTool.get(t.name)?.every((m) => m === 'GET')).map((t) => t.name);
    check(wrongHint.length === 0, 'readOnlyHint is true exactly for the tools that only GET', `wrong: ${wrongHint}`);
    const unhinted = tools.filter((t) => t.description.startsWith('DESTRUCTIVE') && t.annotations.destructiveHint !== true).map((t) => t.name);
    check(unhinted.length === 0, 'tools described as destructive carry destructiveHint', `wrong: ${unhinted}`);
  }

  // ---- seed a small, known state through the same tables the API reads ----
  const db = getDriver();
  const ts = new Date().toISOString();
  await execNamed(db, "INSERT INTO companies (name, created_at) VALUES ('Acme', @ts)", { ts });
  await execNamed(db, "INSERT INTO companies (name, created_at) VALUES ('Globex', @ts)", { ts });
  const acme = (await db.query<{ id: number }>("SELECT id FROM companies WHERE name='Acme'"))[0].id;
  const globex = (await db.query<{ id: number }>("SELECT id FROM companies WHERE name='Globex'"))[0].id;
  // The Inbox lists verified postings only: each needs a source and a retrieval_verified liveness event.
  for (const [cid, title] of [[acme, 'Staff Engineer'], [acme, 'Data Analyst'], [globex, 'Platform Engineer']] as const) {
    const pid = Number((await queryNamed<{ id: number }>(db, "INSERT INTO postings (company_id, title, created_at, updated_at) VALUES (@cid, @title, @ts, @ts) RETURNING id", { cid, title, ts }))[0].id);
    await execNamed(db, "INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (@pid, 'greenhouse-api', @url, @ts, @ts)", { pid, url: `https://jobs.example.test/${pid}`, ts });
    await execNamed(db, "INSERT INTO liveness_events (posting_id, result, code, checked_at) VALUES (@pid, 'active', 'retrieval_verified', @ts)", { pid, ts });
  }
  // Historical onboarding observability (Task #727): two observed 5-minute intervals (one observed ZERO) and an alert transition history.
  const T0 = Math.floor((Date.now() - 24 * 60 * 60 * 1000) / 3_600_000) * 3_600_000;
  const OBS_FROM = new Date(T0).toISOString();
  const OBS_TO = new Date(T0 + 3_600_000).toISOString();
  const OBS_PREV2 = new Date(T0 - 2 * 3_600_000).toISOString();
  const OBS_PREV1 = new Date(T0 - 1 * 3_600_000).toISOString();
  const q = (v: string) => encodeURIComponent(v);
  const gauges = { poolSize: 4, activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 0, queueExecution: 0, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0, oldestClaimAgeSeconds: null };
  for (const [i, dq] of [[0, 3], [1, 0]] as const) {
    const start = new Date(T0 + i * 300_000).toISOString(), end = new Date(T0 + (i + 1) * 300_000).toISOString();
    const counters = { ...emptyCounters(), dequeued: { execution: dq, discovery: 0, maintenance: 0 }, busySeconds: { execution: 60, discovery: 0, maintenance: 0 }, byLane: { 'greenhouse-api': { results: dq, errors: 0, busySeconds: 30 } } };
    await execNamed(db, "INSERT INTO onboarding_metric_intervals (bucket_start_utc, effective_granularity, bucket_end_utc, window_seconds, schema_version, source, coverage, covered_seconds, gap_reason, counters, gauges, written_at) VALUES (@start, 300, @end, 300, @sv, 'pool_collector', 'observed', 300, NULL, @counters, @gauges, @ts)", { start, end, sv: METRICS_SCHEMA_VERSION, counters: JSON.stringify(counters), gauges: JSON.stringify(gauges), ts });
  }
  for (const [i, to] of ['ok', 'firing', 'ok'].entries()) {
    await execNamed(db, "INSERT INTO onboarding_alert_history (alert_key, from_state, to_state, severity, reason, at_utc, evidence) VALUES ('coverage_gap', NULL, @to, 'warning', NULL, @at, '{}')", { to, at: new Date(T0 + (i + 1) * 60_000).toISOString() });
  }
  const firstPosting = (await db.query<{ id: number }>('SELECT MIN(id) AS id FROM postings'))[0].id;
  await execNamed(db, "INSERT INTO sources (company_id, provider, discovery_method, registry_status, scan_status, first_seen_at, last_seen_at) VALUES (@cid, 'greenhouse-api', 'manual', 'enabled', 'ok', @ts, @ts)", { cid: acme, ts });
  await execNamed(db, "INSERT INTO scoring_runs (posting_id, profile_id, score, classification, algo_version, created_at) VALUES (@pid, 'p1', 4.2, 'strong', 'v1', @ts)", { pid: firstPosting, ts });

  // Provider onboarding state (Story #615 / Task #659): a held posting, a board in review, a throttled lane, a case.
  const heldPid = Number((await queryNamed<{ id: number }>(db, "INSERT INTO postings (company_id, title, onboarding_hold, created_at, updated_at) VALUES (@cid, 'Held Role', 'provider_pending', @ts, @ts) RETURNING id", { cid: globex, ts }))[0].id);
  await execNamed(db, "INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (@pid, 'greenhouse-api', 'https://boards.greenhouse.io/inreviewco/jobs/1', @ts, @ts)", { pid: heldPid, ts });
  await execNamed(db, "INSERT INTO board_evidence (provider, board, state, reason, state_changed_at, created_at, updated_at) VALUES ('greenhouse-api', 'inreviewco', 'in_review', 'board_sample_failed', @ts, @ts, @ts)", { ts });
  await execNamed(db, "INSERT INTO board_evidence (provider, board, state, reason, state_changed_at, created_at, updated_at) VALUES ('greenhouse-api', 'secondco', 'in_review', 'board_sample_failed', @ts, @ts, @ts)", { ts });
  await execNamed(db, "INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, http_status, attempt_count, first_attempt_at, next_retry_at, created_at, updated_at) VALUES (@pid, 'boards.greenhouse.io', 'throttled', 'rate_limited', 429, 1, @ts, '2999-01-01T00:00:00.000Z', @ts, @ts)", { pid: heldPid, ts });
  await execNamed(db, "INSERT INTO retrieval_rechecks (posting_id, provider, board, condition, status, requested_by, before_snapshot, created_at) VALUES (@pid, 'greenhouse-api', 'inreviewco', 'identity_mismatch', 'queued', 'test', '{}', @ts)", { pid: heldPid, ts });

  // ---- same state, same facts: tool vs direct API ----
  const cases: [string, Record<string, unknown>, string][] = [
    ['scope_postings_summary', {}, '/postings/summary'],
    ['scope_list_postings', {}, '/postings'],
    ['scope_list_postings', { q: 'engineer', sort: 'company', limit: 2 }, '/postings?q=engineer&sort=company&limit=2'],
    ['scope_list_postings', { company: 'Acme', state: ['pending'] }, '/postings?company=Acme&state=pending'],
    ['scope_get_posting', { id: firstPosting }, `/postings/${firstPosting}`],
    ['scope_ranking_summary', {}, '/ranking/summary'],
    ['scope_list_ranking', {}, '/ranking'],
    ['scope_list_ranking', { scored: true, sort: 'recent' }, '/ranking?scored=true&sort=recent'],
    ['scope_rank_runs', {}, '/rank-runs'],
    ['scope_retrieval_queue_summary', {}, '/retrieval-retry/summary'],
    ['scope_retrieval_queue_items', { view: 'rate_limited' }, '/retrieval-retry/items?view=rate_limited&limit=50'],
    ['scope_pipeline_components', {}, '/pipeline/components'],
    ['scope_schedulers', {}, '/schedulers'],
    ['scope_get_scheduler', { name: 'scan' }, '/schedulers/scan'],
    ['scope_sources_summary', {}, '/sources'],
    ['scope_source_candidates', { status: 'enabled', limit: 10 }, '/sources/candidates?status=enabled&limit=10'],
    ['scope_config', { section: 'onboarding_workers' }, '/onboarding/pool/settings'],
    ['scope_runtime_control', {}, '/runtime-control'],
    ['scope_expiry_report', {}, '/retrieval-retry/auto-delete'],
    ['scope_recipe_metrics', {}, '/recipes/metrics'],
    ['scope_onboarding_unresolved', {}, '/onboarding/unresolved'],
    ['scope_list_applications', {}, '/applications'],
    ['scope_overview', { view: 'observability' }, '/screens/observability'],
    ['scope_overview', { view: 'health' }, '/screens/health'],
    ['scope_overview', { view: 'dashboard' }, '/screens/dashboard'],
    ['scope_config', { section: 'system' }, '/system/settings'],
    ['scope_config', { section: 'retrieval_retry' }, '/retrieval-retry/settings'],
    ['scope_onboarding', {}, '/onboarding'],
    ['scope_recipes', {}, '/recipes'],
    ['scope_posting_rechecks', {}, '/retrieval-retry/rechecks'],
    ['scope_posting_rechecks', { status: 'queued' }, '/retrieval-retry/rechecks?status=queued'],
    ['scope_posting_rechecks', { postingId: 1 }, '/retrieval-retry/rechecks?postingId=1'],
    ['scope_expired_rechecks', { postingId: 1 }, '/retrieval-retry/expired-rechecks?postingId=1'],
    ['scope_revalidations', { postingId: 1 }, '/retrieval-retry/revalidations?postingId=1'],
    ['scope_onboarding_pool', {}, '/onboarding/pool'],
    ['scope_onboarding_queue', { kind: 'execution' }, '/onboarding/queues/execution'],
    ['scope_onboarding_queue', { kind: 'discovery' }, '/onboarding/queues/discovery'],
    ['scope_onboarding_queue', { kind: 'heavy' }, '/onboarding/queues/heavy'],
    ['scope_onboarding_queue', { kind: 'retry' }, '/onboarding/queues/retry'],
    ['scope_onboarding_workers', {}, '/onboarding/workers'],
    ['scope_onboarding_events', { lane: 'linkedin.com', sinceMinutes: 30, limit: 20 }, '/onboarding/events?lane=linkedin.com&sinceMinutes=30&limit=20'],
    ['scope_onboarding_strategy_catalog', {}, '/onboarding/strategy-catalog'],
    ['scope_onboarding_lane_catalog', {}, '/onboarding/lane-catalog?limit=50'],
    ['scope_onboarding_observability_summary', { from: OBS_FROM, to: OBS_TO, granularity: 'native' }, `/onboarding/observability/summary?from=${q(OBS_FROM)}&to=${q(OBS_TO)}&granularity=native`],
    ['scope_onboarding_observability_summary', { from: OBS_FROM, to: OBS_TO, granularity: 'hour' }, `/onboarding/observability/summary?from=${q(OBS_FROM)}&to=${q(OBS_TO)}&granularity=hour`],
    ['scope_onboarding_observability_series', { from: OBS_FROM, to: OBS_TO, metric: 'dequeued', group: 'execution' }, `/onboarding/observability/series?from=${q(OBS_FROM)}&to=${q(OBS_TO)}&metric=dequeued&group=execution`],
    ['scope_onboarding_observability_series', { from: OBS_FROM, to: OBS_TO, metric: 'results', lane: 'greenhouse-api' }, `/onboarding/observability/series?from=${q(OBS_FROM)}&to=${q(OBS_TO)}&metric=results&lane=greenhouse-api`],
    ['scope_onboarding_observability_lanes', { from: OBS_FROM, to: OBS_TO, limit: 1 }, `/onboarding/observability/lanes?from=${q(OBS_FROM)}&to=${q(OBS_TO)}&limit=1`],
    ['scope_onboarding_observability_alerts', { from: OBS_FROM, to: OBS_TO, limit: 2 }, `/onboarding/observability/alerts?from=${q(OBS_FROM)}&to=${q(OBS_TO)}&limit=2`],
    ['scope_onboarding_observability_alerts', { from: OBS_FROM, to: OBS_TO, status: 'firing' }, `/onboarding/observability/alerts?from=${q(OBS_FROM)}&to=${q(OBS_TO)}&status=firing`],
  ];
  for (const [tool, args, path] of cases) {
    const [m, d] = [await viaMcp(tool, args), await direct(path)];
    check(m.payload.apiStatus === d.body.status && same(m.payload.data, d.body.data, ['asOf', 'claimAgeSeconds']) && m.payload.httpStatus === d.http,
      `${tool} ${JSON.stringify(args)} matches GET ${path}`,
      `${tool} differs from ${path} (HTTP ${m.payload.httpStatus} vs ${d.http})\n  ${differences(strip(m.payload.data), strip(d.body.data)).slice(0, 5).join('\n  ')}`);
  }

  // ---- the seeded facts actually reached the answer (not two empty answers agreeing) ----
  {
    const m = await viaMcp('scope_postings_summary');
    const total = (m.payload.data as { total: number }).total;
    check(total === 3, 'seeded state is visible through the MCP (3 postings)', `total=${total}`);
    const l = await viaMcp('scope_list_postings', { company: 'Acme' });
    check((l.payload.data as { total: number }).total === 2, 'company filter reaches the API (Acme has 2)', JSON.stringify(l.payload).slice(0, 200));
    // sort must reach the API: by company Acme comes first, by default (recent) the newest posting (Globex) does
    const bySort = await viaMcp('scope_list_postings', { q: 'engineer', sort: 'company' });
    const first = (bySort.payload.data as { items: { company: string }[] }).items[0]?.company;
    check(first === 'Acme', 'sort parameter reaches the API (company order puts Acme first)', `first=${first}`);
  }

  // ---- onboarding facts reached the answer: in-review board, held count, throttled lane with cooldown ----
  {
    const o = (await viaMcp('scope_onboarding')).payload.data as { totals: { held: number; byReason: Record<string, number> }; scopes: { board: string | null; state: string; heldPostings: number }[] };
    const board = o.scopes.find((x) => x.board === 'inreviewco');
    check(o.totals.held === 1 && o.totals.byReason.provider_pending === 1 && board?.state === 'in_review' && board.heldPostings === 1, 'onboarding: held count and the in_review board are visible through the MCP', JSON.stringify(o).slice(0, 300));
    const c = (await viaMcp('scope_posting_rechecks', { status: 'queued' })).payload.data as { cases: { condition: string }[] };
    check(c.cases.length === 1 && c.cases[0].condition === 'identity_mismatch', 'cases: the queued re-evaluation case is visible through the MCP');
  }

  // ---- historical onboarding observability (Task #727): seeded facts reached the answer; null/coverage kept; typed errors identical; config block equals the HTTP block ----
  {
    const range = `from=${q(OBS_FROM)}&to=${q(OBS_TO)}`;
    const rargs = { from: OBS_FROM, to: OBS_TO };
    const sum = (await viaMcp('scope_onboarding_observability_summary', { ...rargs, granularity: 'native' })).payload.data as { totals: { dequeued: { execution: { value: number } } } };
    check(sum.totals.dequeued.execution.value === 3, 'observability summary: the seeded dequeued total (3) reaches the MCP answer', JSON.stringify(sum).slice(0, 300));
    const ser = (await viaMcp('scope_onboarding_observability_series', { ...rargs, metric: 'dequeued', granularity: 'native' })).payload.data as { buckets: { metric: { value: number | null } }[] };
    check(ser.buckets.length === 2 && ser.buckets[1].metric.value === 0, 'observability series: an observed zero stays 0 through the MCP', JSON.stringify(ser).slice(0, 300));
    const hr = (await viaMcp('scope_onboarding_observability_series', { from: OBS_PREV2, to: OBS_PREV1, metric: 'dequeued', granularity: 'hour' })).payload.data as { buckets: { metric: { value: number | null; unavailable?: string } }[] };
    check(hr.buckets[0].metric.value === null && hr.buckets[0].metric.unavailable === 'not_observed', 'observability series: an unobserved hour is null/not_observed, never zero, through the MCP', JSON.stringify(hr).slice(0, 300));
    const al = (await viaMcp('scope_onboarding_observability_alerts', { ...rargs, limit: 2 })).payload.data as { history: unknown[]; nextCursor: string | null };
    check(al.history.length === 2 && al.nextCursor !== null, 'observability alerts: bounded page with a cursor through the MCP', JSON.stringify(al).slice(0, 300));
    const page2 = await viaMcp('scope_onboarding_observability_alerts', { ...rargs, limit: 2, cursor: al.nextCursor as string });
    const page2d = await direct(`/onboarding/observability/alerts?${range}&limit=2&cursor=${al.nextCursor}`);
    check(same(page2.payload.data, page2d.body.data) && (page2.payload.data as { history: unknown[] }).history.length === 1, 'observability alerts: the cursor page equals the HTTP cursor page', JSON.stringify(page2.payload).slice(0, 300));
    // same typed 4xx as the API for a range the API refuses
    const [bm, bd] = [await viaMcp('scope_onboarding_observability_summary', { from: OBS_TO, to: OBS_FROM }), await direct(`/onboarding/observability/summary?from=${q(OBS_TO)}&to=${q(OBS_FROM)}`)];
    check(bd.http === 400 && bm.isError && bm.payload.httpStatus === 400 && bm.payload.reason === bd.body.reason, 'observability: an invalid range is the same 400 and reason as the API, isError', JSON.stringify([bm.payload, bd]).slice(0, 300));
    const [cm, cd] = [await viaMcp('scope_onboarding_observability_config'), await direct('/system/settings')];
    const cfg = (cd.body.data as { onboardingObservability?: unknown }).onboardingObservability;
    check(cfg !== undefined && same((cm.payload.data as { onboardingObservability: unknown }).onboardingObservability, cfg) && Object.keys(cm.payload.data as object).join() === 'onboardingObservability',
      'scope_onboarding_observability_config equals the onboardingObservability block of GET /system/settings', JSON.stringify([cm.payload, cd.body]).slice(0, 300));
    const before = JSON.stringify([(await db.query('SELECT COUNT(*) AS n FROM onboarding_metric_intervals'))[0], (await db.query('SELECT COUNT(*) AS n FROM onboarding_alert_history'))[0]]);
    for (const t of ['summary', 'series', 'lanes', 'alerts']) await viaMcp(`scope_onboarding_observability_${t}`, { ...rargs, ...(t === 'series' ? { metric: 'dequeued' } : {}) });
    check(before === JSON.stringify([(await db.query('SELECT COUNT(*) AS n FROM onboarding_metric_intervals'))[0], (await db.query('SELECT COUNT(*) AS n FROM onboarding_alert_history'))[0]]), 'the historical tools write nothing (row counts unchanged)');
  }

  // ---- maintenance: parity except the one documented removal ----
  {
    const [m, d] = [await viaMcp('scope_maintenance_status'), await direct('/maintenance')];
    const { backupDir, ...rest } = d.body.data as Record<string, unknown>;
    check(typeof backupDir === 'string' && (m.payload.data as Record<string, unknown>).backupDir === undefined && same(m.payload.data, rest, ['nextRunAt']) && m.payload.redacted?.[0] === 'backupDir',
      'scope_maintenance_status equals GET /maintenance minus backupDir', JSON.stringify(m.payload).slice(0, 300));
  }

  // ---- MCP-side paging of an answer the API returns whole ----
  {
    const whole = (await direct('/onboarding')).body.data as { scopes: unknown[]; totals: unknown };
    const m = (await viaMcp('scope_onboarding', { limit: 1, offset: 1 })).payload;
    const cut = m.data as { scopes: unknown[]; totals: unknown };
    check(whole.scopes.length >= 2 && same(cut.scopes, whole.scopes.slice(1, 2)) && same(cut.totals, whole.totals) && m.page?.total === whole.scopes.length && m.page?.nextOffset === (whole.scopes.length > 2 ? 2 : null),
      'a paged answer is the requested slice, keeps the totals and says where the next page starts', JSON.stringify(m).slice(0, 300));
  }

  // ---- commands reach the API action and its refusals come back unchanged ----
  {
    const limits = await viaMcp('scope_update_worker_limits', { execution: 3 });
    const after = (await direct('/onboarding/pool/settings')).body.data as { maxima: { execution: number } };
    check(!limits.isError && after.maxima.execution === 3, 'scope_update_worker_limits changes the limit the API reports', JSON.stringify(limits.payload));
    const paused = await viaMcp('scope_update_scheduler', { name: 'scan', enabled: false });
    const scan = (await direct('/schedulers/scan')).body.data as { configured: { enabled: boolean } };
    check(!paused.isError && scan.configured.enabled === false, 'scope_update_scheduler disables the job', JSON.stringify(paused.payload));
    const miscounted = await viaMcp('scope_delete_postings', { postingIds: [heldPid], confirmCount: 2 });
    check(miscounted.isError && miscounted.payload.httpStatus === 400 && (await direct(`/postings/${heldPid}`)).http === 200, 'scope_delete_postings with a wrong confirmCount deletes nothing', JSON.stringify(miscounted.payload));
    const deleted = await viaMcp('scope_delete_postings', { postingIds: [firstPosting], confirmCount: 1 });
    check((deleted.payload.data as { refused: { reason: string }[] }).refused[0]?.reason === 'not_in_retrieval_queue', 'scope_delete_postings returns the API refusal of a posting outside the queue', JSON.stringify(deleted.payload));
  }

  // ---- the web app's functions: every web route forwards to the API or says why the MCP does not offer it ----
  {
    const { WEB_ONLY_EXCLUDED } = await load('src/scope-mcp/route-exposure.ts') as typeof import('../src/scope-mcp/route-exposure.ts');
    const webApi = join(ROOT, 'web/src/app/api');
    const webRoutes = (readdirSync(webApi, { recursive: true }) as string[]).filter((f) => f.endsWith('route.ts')).map((f) => dirname(f));
    const excluded = (r: string) => Object.keys(WEB_ONLY_EXCLUDED).some((k) => r === k || r.startsWith(`${k}/`));
    const undecided = webRoutes.filter((r) => !excluded(r) && !/callApi|forwardToApi/.test(readFileSync(join(webApi, r, 'route.ts'), 'utf8')));
    check(undecided.length === 0, `all ${webRoutes.length} web routes forward to the API or are excluded with a reason`, `undecided web routes: ${undecided}`);
  }

  // ---- the person's files and tracker: each tool acts, and each write refuses a wrong input ----
  {
    const privateDir = process.env.SCOPE_PRIVATE_DIR!;
    mkdirSync(join(privateDir, 'data'), { recursive: true });
    mkdirSync(join(privateDir, 'config'), { recursive: true });
    const read = (...p: string[]) => (existsSync(join(privateDir, ...p)) ? readFileSync(join(privateDir, ...p), 'utf8') : '');
    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(join(privateDir, 'data', 'applications.md'), `# Applications Tracker\n\n| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n|---|---|---|---|---|---|---|---|---|\n| 1 | ${today} | Initech | Engineer | 4.0/5 | Evaluated | ❌ | - | - |\n`);
    execFileSync(process.execPath, [join(ROOT, 'src/tracker/service.ts'), 'import'], { cwd: ROOT, env: process.env, stdio: 'pipe' });
    const { versionId } = await new ResumeStore(getDriver()).create('Main', '# SRE');
    for (const [url, company] of [['https://jobs.example.test/n', 'Hooli'], ['https://jobs.example.test/o', 'Initech']]) {
      await getDriver().exec('INSERT INTO scan_history(url,first_seen,portal,title,company,status,location,fingerprint,posted_at) VALUES(?,?,?,?,?,?,?,?,?)', [url, today, 'ashby-full', 'SRE', company, 'added', 'Remote', '', '']);
      // What is new lists matches: each found job is a released posting already scored against the active resume.
      const pid = Number((await getDriver().query<{ id: number }>('INSERT INTO postings (title, created_at, updated_at) VALUES (?, ?, ?) RETURNING id', ['SRE', today, today]))[0].id);
      await getDriver().exec("INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (?, 'ashby', ?, ?, ?)", [pid, url, today, today]);
      await getDriver().exec("INSERT INTO liveness_events (posting_id, result, code, checked_at) VALUES (?, 'active', 'retrieval_verified', ?)", [pid, today]);
      await getDriver().exec("INSERT INTO posting_matches (posting_id, resume_version_id, scoring_version, facts_id, status, percent, explanation, scored_at) VALUES (?, ?, 'v', 1, 'scored', 70, '{}', ?)", [pid, versionId, today]);
    }
    mkdirSync(process.env.SCOPE_LOG_DIR!, { recursive: true });
    writeFileSync(join(process.env.SCOPE_LOG_DIR!, `email-intake-${today}.jsonl`), `${JSON.stringify({ level: 'INFO', runId: 'r1', message: 'password=not-a-real-value-1', metadata: { refresh_token: 'not-a-real-value-2' } })}\n`);

    const ok = async (tool: string, args: Record<string, unknown> = {}) => {
      const answer = await viaMcp(tool, args);
      check(!answer.isError, `${tool} succeeds`, `${tool}: ${JSON.stringify(answer.payload).slice(0, 300)}`);
      return answer.payload.data as any;
    };
    /** Refused by the tool schema or by the API; either way the answer is an error. */
    const refused = async (tool: string, args: Record<string, unknown>) => {
      const res = await fetch(`${mcpBase}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
      });
      const body = (await res.json()) as { error?: unknown; result?: { isError?: boolean } };
      check(!!body.error || body.result?.isError === true, `${tool} refuses a wrong input`, `${tool} accepted ${JSON.stringify(args)}`);
    };

    const changed = await ok('scope_set_application_status', { applicationNumber: 1, status: 'Applied' });
    check(changed?.status === 'Applied', 'the status is changed', JSON.stringify(changed));
    await refused('scope_set_application_status', { applicationNumber: 1, status: 'Hired|x' });
    const logged = await ok('scope_log_followup', { appNum: 1, company: 'Initech', channel: 'Email' });
    await refused('scope_log_followup', { appNum: 1, company: 'Initech', date: '2026-02-31' });
    const due = await ok('scope_followups', { full: true });
    check(due?.available === true, 'follow-ups are computed', JSON.stringify(due).slice(0, 200));
    await ok('scope_delete_followup', { num: logged?.num });
    await refused('scope_delete_followup', { num: 999 });
    await ok('scope_pin_followup_date', { appNum: 1, date: '2030-01-15' });
    check(read('data', 'follow-ups.md').includes('2030-01-15'), 'the date is pinned', read('data', 'follow-ups.md'));
    await refused('scope_pin_followup_date', { appNum: 1, date: '2030-13-01' });
    await ok('scope_unpin_followup_date', { appNum: 1 });
    await refused('scope_unpin_followup_date', { appNum: 0 });
    await ok('scope_update_followup_cadence', { applied_first_days: 9 });
    await refused('scope_update_followup_cadence', {});
    const cadence = await ok('scope_followup_cadence');
    check(cadence?.overrides?.applied_first_days === 9, 'the cadence override is read back', JSON.stringify(cadence));
    await ok('scope_update_profile', { name: 'Test Person', roles: ['SRE'] });
    check(read('config', 'profile.yml').includes('Test Person'), 'the profile is written', read('config', 'profile.yml').slice(0, 200));
    await refused('scope_update_profile', {});
    await ok('scope_update_search_filters', { roles: ['Platform Engineer'], location: ['Remote'] });
    check(read('portals.yml').includes('Platform Engineer'), 'the filters are written', read('portals.yml').slice(0, 200));
    await refused('scope_update_search_filters', { roles: ['  '] });
    const setup = await ok('scope_setup_check');
    check(Array.isArray(setup?.missing), 'the setup check lists what is missing', JSON.stringify(setup));
    const news = await ok('scope_whats_new');
    check(news?.count === 1 && news.offers[0].company === 'Hooli', 'only companies not yet evaluated are new', JSON.stringify(news));
    const log = await ok('scope_component_log', { component: 'email-intake' });
    check(log?.entries.length === 1 && !JSON.stringify(log).includes('not-a-real-value-1') && !JSON.stringify(log).includes('not-a-real-value-2'), 'log secrets are redacted', JSON.stringify(log));
    await refused('scope_component_log', { component: '../etc' });
    const preview = await ok('scope_delete_application', { applicationNumber: 1, dryRun: true });
    check(preview?.dryRun === true, 'a dry run is reported', JSON.stringify(preview));
    await refused('scope_delete_application', { applicationNumber: 999 });
    await ok('scope_delete_application', { applicationNumber: 1 });
    const left = (await direct('/applications')).body;
    check(left.status === 'no_data', 'the application is removed', JSON.stringify(left));
  }

  // ---- status semantics: the same reason and class of answer as the API ----
  {
    const [m, d] = [await viaMcp('scope_get_posting', { id: 999999 }), await direct('/postings/999999')];
    check(d.http === 404 && m.isError && m.payload.httpStatus === 404 && m.payload.reason === d.body.reason && m.payload.apiStatus === d.body.status,
      'unknown posting: same 404, same reason, isError', JSON.stringify([m.payload, d]).slice(0, 300));

    db.exec('DROP TABLE sources');
    const [me, de] = [await viaMcp('scope_sources_summary'), await direct('/sources')];
    check(de.body.status === 'error' && me.isError && me.payload.apiStatus === 'error' && me.payload.reason === de.body.reason,
      'unreadable table: same error reason, isError', JSON.stringify([me.payload, de]).slice(0, 300));
  }
} finally {
  await new Promise((r) => mcp.close(r));
  await api.close();
  resetDbForTests();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  releaseSandbox(sandbox);
}
