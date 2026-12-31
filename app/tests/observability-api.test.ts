// tests/observability-api.test.ts — Story #235 Task #240: regression suite
// for src/observability-api/*. Uses an isolated PostgreSQL schema (never
// the operational database) via SCOPE_DB, set BEFORE any
// getDriver() call, per REP-0020/#98's "reintroduce the RESERVED-sentinel bug"
// guardrail — this suite writes only to its own temp DB.
import { pass, fail, createSandbox, releaseSandbox } from './helpers.mjs';
import { pathToFileURL } from 'url';
import { join } from 'path';
import { ROOT } from './helpers.mjs';

const sandbox = createSandbox('observability-api-test-');
const dbPath = join(sandbox, 'scope-test.db');
const savedEnv = { db: process.env.SCOPE_DB, log: process.env.SCOPE_LOG_DIR, backup: process.env.SCOPE_BACKUP_DIR };
process.env.SCOPE_DB = dbPath;
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs'); // route errors are logged now; never into the real logs/
process.env.SCOPE_BACKUP_DIR = join(sandbox, 'backups'); // the API now honours a maintenance fence held by another process; never read the real one (Issue #347)

const { buildServer } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'server.ts')).href);
const { getDriver, resetDbForTests } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'db.ts')).href);
resetDbForTests();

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

const app = buildServer();

try {
  // ---------------------------------------------------------------------
  // health / meta / openapi — no DB dependency
  // ---------------------------------------------------------------------
  {
    const res = await app.inject({ method: 'GET', url: '/health' });
    const body = res.json();
    if (res.statusCode === 200 && body.status === 'ok' && typeof body.data.uptimeSeconds === 'number') {
      pass('GET /health returns ok with uptimeSeconds');
    } else {
      fail(`GET /health unexpected: ${res.statusCode} ${JSON.stringify(body)}`);
    }
  }

  {
    const res = await app.inject({ method: 'GET', url: '/meta' });
    const body = res.json();
    if (res.statusCode === 200 && body.status === 'ok' && body.data.name === 'scope-observability-api') {
      pass('GET /meta returns ok with API name');
    } else {
      fail(`GET /meta unexpected: ${res.statusCode} ${JSON.stringify(body)}`);
    }
  }

  {
    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    const body = res.json();
    if (res.statusCode === 200 && body.openapi === '3.0.3' && body.paths['/schedulers']) {
      pass('GET /openapi.json returns a valid OpenAPI 3.0.3 document');
    } else {
      fail(`GET /openapi.json unexpected: ${res.statusCode}`);
    }
  }

  // ---------------------------------------------------------------------
  // schedulers — always "configured" from runtime_settings defaults, even
  // against an empty fresh DB (no-data-safe by construction)
  // ---------------------------------------------------------------------
  {
    const res = await app.inject({ method: 'GET', url: '/schedulers' });
    const body = res.json();
    const names = body.data?.schedulers?.map((s) => s.name).sort();
    if (res.statusCode === 200 && body.status === 'ok'
        && JSON.stringify(names) === JSON.stringify(['discovery', 'gmail-intake', 'rank', 'scan'])) {
      pass('GET /schedulers lists all four schedulers with configured + occurrence');
    } else {
      fail(`GET /schedulers unexpected: ${JSON.stringify(body)}`);
    }
  }

  {
    const res = await app.inject({ method: 'GET', url: '/schedulers/scan' });
    const body = res.json();
    // Only the DB-derived "configured" fields are asserted here.
    if (res.statusCode === 200 && body.data.name === 'scan' && body.data.configured.pollIntervalMinutes === 360) {
      pass('GET /schedulers/scan returns configured data from runtime_settings defaults');
    } else {
      fail(`GET /schedulers/scan unexpected: ${JSON.stringify(body)}`);
    }
  }

  {
    const res = await app.inject({ method: 'GET', url: '/schedulers/bogus' });
    const body = res.json();
    if (res.statusCode === 404 && body.status === 'error') {
      pass('GET /schedulers/bogus 404s with an error envelope, never a fabricated status');
    } else {
      fail(`GET /schedulers/bogus unexpected: ${res.statusCode} ${JSON.stringify(body)}`);
    }
  }

  // ---------------------------------------------------------------------
  // PATCH /schedulers/:name — schedule save integrity (Story #396, Task #398)
  // ---------------------------------------------------------------------
  {
    const res = await app.inject({
      method: 'PATCH',
      url: '/schedulers/gmail-intake',
      payload: { enabled: true, mode: 'daily', dailyTime: '22:32' },
    });
    const body = res.json();
    if (res.statusCode === 200 && body.status === 'ok' && body.data.configured.mode === 'daily' && body.data.configured.dailyTime === '22:32') {
      pass('PATCH /schedulers/gmail-intake persists a daily-mode save (real mode/dailyTime columns) and echoes it back');
    } else {
      fail(`PATCH /schedulers/gmail-intake unexpected: ${res.statusCode} ${JSON.stringify(body)}`);
    }

    const reread = await app.inject({ method: 'GET', url: '/schedulers/gmail-intake' });
    const rereadBody = reread.json();
    if (rereadBody.data.configured.mode === 'daily' && rereadBody.data.configured.dailyTime === '22:32') {
      pass('GET /schedulers/gmail-intake reads back the persisted mode/dailyTime from scheduler_jobs (single source)');
    } else {
      fail(`GET /schedulers/gmail-intake after PATCH mismatch: ${JSON.stringify(rereadBody)}`);
    }
  }

  {
    const res = await app.inject({
      method: 'PATCH',
      url: '/schedulers/gmail-intake',
      payload: { mode: 'interval', windowStart: '10:00', windowEnd: '08:00', cadenceMinutes: 30 },
    });
    const body = res.json();
    if (res.statusCode === 400 && body.status === 'error' && typeof body.reason === 'string') {
      pass('PATCH /schedulers/gmail-intake rejects an invalid window (start >= end) with a clear 400, never a silent write');
    } else {
      fail(`PATCH invalid-window unexpected: ${res.statusCode} ${JSON.stringify(body)}`);
    }

    const reread = await app.inject({ method: 'GET', url: '/schedulers/gmail-intake' });
    const rereadBody = reread.json();
    if (rereadBody.data.configured.mode === 'daily' && rereadBody.data.configured.dailyTime === '22:32') {
      pass('A rejected PATCH leaves the previously-persisted schedule untouched');
    } else {
      fail(`Rejected PATCH mutated state anyway: ${JSON.stringify(rereadBody)}`);
    }
  }

  {
    // Simulate a write-time failure (e.g. the transient PostgreSQL contention this fix
    // targets) by dropping the table PATCH writes into. Before this fix an
    // exception here escaped as an unhandled error; now the route must
    // catch it and return a clean { status: "error" } envelope with a real
    // reason, never a bare/opaque 500.
    const db = getDriver();
    await db.exec("CREATE OR REPLACE FUNCTION fail_scheduler_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected scheduler write failure'; END $$");
    await db.exec("CREATE TRIGGER fail_scheduler_update BEFORE UPDATE ON scheduler_jobs FOR EACH ROW EXECUTE FUNCTION fail_scheduler_update()");
    const res = await app.inject({
      method: 'PATCH',
      url: '/schedulers/gmail-intake',
      payload: { enabled: true, mode: 'daily', dailyTime: '09:00' },
    });
    const body = res.json();
    if (res.statusCode === 500 && body.status === 'error' && typeof body.reason === 'string' && body.reason.length > 0) {
      pass('PATCH /schedulers/gmail-intake returns an honest error envelope (not an unhandled crash) when the write fails');
    } else {
      fail(`PATCH write-failure path unexpected: ${res.statusCode} ${JSON.stringify(body)}`);
    }
    await db.exec('DROP TRIGGER fail_scheduler_update ON scheduler_jobs');
    await db.exec('DROP FUNCTION fail_scheduler_update()');
  }

  // ---------------------------------------------------------------------
  // origin-guard (Taiga SCOPE Story #8 / Task #33) — every route, GET and
  // PATCH alike, is gated by the same shared origin-guard used by the web
  // dashboard's own /api routes (web/src/lib/origin-guard.ts).
  // ---------------------------------------------------------------------
  {
    const res = await app.inject({
      method: 'GET',
      url: '/schedulers',
      headers: { host: '127.0.0.1:4310', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
    });
    const body = res.json();
    if (res.statusCode === 403 && body.status === 'error' && /cross-origin/.test(body.reason)) {
      pass('GET /schedulers from an unauthorized cross-site origin is rejected (403)');
    } else {
      fail(`GET /schedulers cross-site origin unexpected: ${res.statusCode} ${JSON.stringify(body)}`);
    }
  }

  {
    const res = await app.inject({
      method: 'PATCH',
      url: '/schedulers/gmail-intake',
      headers: { host: '127.0.0.1:4310', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
      payload: { enabled: false },
    });
    const body = res.json();
    if (res.statusCode === 403 && body.status === 'error') {
      pass('PATCH /schedulers/:name from an unauthorized cross-site origin is rejected (403), write endpoint is guarded too');
    } else {
      fail(`PATCH /schedulers/gmail-intake cross-site origin unexpected: ${res.statusCode} ${JSON.stringify(body)}`);
    }

    const before = await app.inject({ method: 'GET', url: '/schedulers/gmail-intake' });
    const beforeConfigured = before.json().data.configured;
    const rejected = await app.inject({
      method: 'PATCH',
      url: '/schedulers/gmail-intake',
      headers: { host: '127.0.0.1:4310', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
      payload: { enabled: false, mode: 'daily', dailyTime: '01:00' },
    });
    const reread = await app.inject({ method: 'GET', url: '/schedulers/gmail-intake' });
    const rereadConfigured = reread.json().data.configured;
    if (rejected.statusCode === 403 && JSON.stringify(rereadConfigured) === JSON.stringify(beforeConfigured)) {
      pass('A rejected cross-site PATCH never reaches the write path — prior schedule is untouched');
    } else {
      fail(`A rejected cross-site PATCH mutated state anyway: before=${JSON.stringify(beforeConfigured)} after=${JSON.stringify(rereadConfigured)}`);
    }
  }

  {
    // The dashboard's own real-world path: a LAN client's browser fetches
    // the dashboard at http://devbox:3000 (or a LAN IP), and Next's
    // built-in rewrites() proxies /api/observability/* to this server —
    // forwarding the browser's original Host/Origin/Sec-Fetch-Site headers
    // VERBATIM (confirmed against the real running proxy while building
    // this Task: it does not rewrite Host to this server's own authority).
    // This must still pass: the guard trusts this server's own verified
    // loopback bind for F2 and only enforces Origin/Sec-Fetch-Site (F1).
    const res = await app.inject({
      method: 'GET',
      url: '/schedulers',
      headers: { host: 'devbox:3000', 'sec-fetch-site': 'same-origin', origin: 'http://devbox:3000' },
    });
    const body = res.json();
    if (res.statusCode === 200 && body.status === 'ok') {
      pass("GET /schedulers from the dashboard's proxied same-origin request still works, even with the browser's original (non-loopback) Host forwarded verbatim");
    } else {
      fail(`GET /schedulers dashboard-path unexpected: ${res.statusCode} ${JSON.stringify(body)}`);
    }
    if (res.headers['access-control-allow-origin'] === 'http://devbox:3000') {
      pass('CORS reflects the allowed request origin instead of a blanket "*"');
    } else {
      fail(`CORS header unexpected: ${JSON.stringify(res.headers['access-control-allow-origin'])}`);
    }
  }

  {
    const res = await app.inject({ method: 'GET', url: '/schedulers' });
    if (res.headers['access-control-allow-origin'] === '*') {
      fail('CORS still emits a blanket "*" for a request with no Origin header');
    } else {
      pass('No blanket "*" CORS header is ever sent');
    }
  }

  // ---------------------------------------------------------------------
  // sources / rank-runs — no_data path against the empty fresh DB
  // ---------------------------------------------------------------------
  {
    const res = await app.inject({ method: 'GET', url: '/sources' });
    const body = res.json();
    if (res.statusCode === 200 && body.status === 'no_data') {
      pass('GET /sources reports no_data honestly on an empty sources table');
    } else {
      fail(`GET /sources unexpected: ${JSON.stringify(body)}`);
    }
  }

  {
    const res = await app.inject({ method: 'GET', url: '/rank-runs' });
    const body = res.json();
    if (res.statusCode === 200 && body.status === 'no_data') {
      pass('GET /rank-runs reports no_data honestly on an empty scoring_runs table');
    } else {
      fail(`GET /rank-runs unexpected: ${JSON.stringify(body)}`);
    }
  }

  // ---------------------------------------------------------------------
  // sources / rank-runs — ok path with seeded aggregate data
  // ---------------------------------------------------------------------
  {
    const db = getDriver();
    const now = new Date().toISOString();
    await execNamed(db, "INSERT INTO companies (name, created_at) VALUES ('Acme', @ts)", { ts: now });
    const companyId = (await db.query<{ id: number }>("SELECT id FROM companies WHERE name = 'Acme'"))[0].id;
    await execNamed(db,
      "INSERT INTO sources (company_id, provider, discovery_method, registry_status, scan_status, first_seen_at, last_seen_at) "
      + "VALUES (@company_id, 'greenhouse', 'manual', 'enabled', 'ok', @ts, @ts)",
      { company_id: companyId, ts: now });
    const postingId = Number((await queryNamed<{ id: number }>(db,
      "INSERT INTO postings (company_id, title, created_at, updated_at) VALUES (@company_id, 'Engineer', @ts, @ts) RETURNING id",
      { company_id: companyId, ts: now }))[0].id);
    await execNamed(db,
      "INSERT INTO scoring_runs (posting_id, profile_id, score, classification, algo_version, created_at) "
      + "VALUES (@posting_id, 'default', 0.8, 'STRONG_FIT', 'v1', @ts)",
      { posting_id: postingId, ts: now });

    const sourcesRes = await app.inject({ method: 'GET', url: '/sources' });
    const sourcesBody = sourcesRes.json();
    if (sourcesBody.status === 'ok' && sourcesBody.data.total === 1 && sourcesBody.data.enabledCount === 1) {
      pass('GET /sources aggregates seeded rows correctly (total + enabledCount)');
    } else {
      fail(`GET /sources aggregate mismatch: ${JSON.stringify(sourcesBody)}`);
    }
    // Story #196: registry lifecycle + ATS Source Discovery visibility.
    await execNamed(db,
      "INSERT INTO sources (company_id, provider, board_identifier, endpoint, discovery_method, registry_status, discovery_signal, confirmed_at, first_seen_at, last_seen_at) "
      + "VALUES (@company_id, 'lever', 'https://api.lever.co/v0/postings/acme', 'https://api.lever.co/v0/postings/acme', 'discover-ats', 'proposed', 'posting_sources', @ts, @ts, @ts)",
      { company_id: companyId, ts: now });
    await execNamed(db,
      "INSERT INTO discovery_runs (run_id, trigger, status, started_at, finished_at, candidates, proposed_created) VALUES ('discovery-test', 'manual', 'success', @ts, @ts, 1, 1)",
      { ts: now });
    const richBody = (await app.inject({ method: 'GET', url: '/sources' })).json();
    const byReg = Object.fromEntries(richBody.data.byRegistryStatus.map((r) => [r.registry_status, r.count]));
    if (byReg.enabled === 1 && byReg.proposed === 1 && richBody.data.promotableCount === 1 && richBody.data.lastDiscoveryRun?.runId === 'discovery-test') {
      pass('GET /sources reports byRegistryStatus, promotableCount and the last ATS Source Discovery run');
    } else {
      fail(`GET /sources registry lifecycle mismatch: ${JSON.stringify(richBody)}`);
    }
    const cand = (await app.inject({ method: 'GET', url: '/sources/candidates' })).json();
    if (cand.status === 'ok' && cand.data.candidates.length === 1 && cand.data.candidates[0].promotable === true && cand.data.candidates[0].discoverySignal === 'posting_sources') {
      pass('GET /sources/candidates lists the proposed source with provenance and promotable=true');
    } else {
      fail(`GET /sources/candidates mismatch: ${JSON.stringify(cand)}`);
    }
    const bad = await app.inject({ method: 'GET', url: '/sources/candidates?status=bogus' });
    if (bad.statusCode === 400) pass('GET /sources/candidates rejects an unknown registry status with 400');
    else fail(`GET /sources/candidates?status=bogus -> ${bad.statusCode}`);
    if (!sourcesBody.data.rows) {
      pass('GET /sources never exposes a per-source row dump, only aggregates');
    } else {
      fail('GET /sources leaked a per-source dump');
    }

    const rankRes = await app.inject({ method: 'GET', url: '/rank-runs' });
    const rankBody = rankRes.json();
    if (rankBody.status === 'ok' && rankBody.data.total === 1 && rankBody.data.lastRunAt === now) {
      pass('GET /rank-runs aggregates seeded scoring_runs correctly');
    } else {
      fail(`GET /rank-runs aggregate mismatch: ${JSON.stringify(rankBody)}`);
    }
    if (!rankBody.data.rows) {
      pass('GET /rank-runs never exposes an individual posting score');
    } else {
      fail('GET /rank-runs leaked an individual score row');
    }
  }

  // ---------------------------------------------------------------------
  // Email intake runtime state (Story #396, Task #400/#401) — retired by
  // Taiga SCOPE Story #7 / Task #31 (ADR-0035). The old email-intake-only
  // runtime_settings run-state slot is gone; scheduler_occurrences (real
  // rows exercised below) is now the single evidence source for all four
  // scheduled jobs, so the API no longer reports a `runState` field at all.
  // ---------------------------------------------------------------------
  {
    const res = await app.inject({ method: 'GET', url: '/schedulers/gmail-intake' });
    const body = res.json();
    if (res.statusCode === 200 && body.data.runState === undefined) {
      pass('GET /schedulers/gmail-intake no longer reports a runState field — occurrence is the sole evidence source');
    } else {
      fail(`GET /schedulers/gmail-intake unexpectedly still reports runState: ${JSON.stringify(body.data?.runState)}`);
    }

    const scanRes = await app.inject({ method: 'GET', url: '/schedulers/scan' });
    const scanBody = scanRes.json();
    if (scanBody.data.runState === undefined) {
      pass('GET /schedulers/scan reports no runState field, same as gmail-intake — uniform contract across all four jobs');
    } else {
      fail(`GET /schedulers/scan runState unexpected: ${JSON.stringify(scanBody.data.runState)}`);
    }
  }

  // ---------------------------------------------------------------------
  // scheduler occurrence contract (Task #516/#517, ADR-0029) — the real
  // per-occurrence evidence Health's freshness/trust rule consumes, never
  // a log-tail proxy.
  // ---------------------------------------------------------------------
  {
    const res = await app.inject({ method: 'GET', url: '/schedulers/scan' });
    const body = res.json();
    if (body.data.occurrence && body.data.occurrence.evidenceState === 'no_evidence' && body.data.occurrence.latest === null) {
      pass('GET /schedulers/scan reports occurrence.evidenceState "no_evidence" with no scheduler_occurrences rows — never a fabricated fresh verdict');
    } else {
      fail(`GET /schedulers/scan occurrence unexpected on empty table: ${JSON.stringify(body.data.occurrence)}`);
    }
  }

  {
    const db = getDriver();
    const now = new Date().toISOString();
    await db.exec(
      `INSERT INTO scheduler_occurrences (job_key, scheduled_for, status, started_at, finished_at, duration_ms, run_id, exit_code, error_message, log_ref, created_at, updated_at)
       VALUES (?, ?, 'completed', ?, ?, 1200, 'occ-run-1', 0, NULL, NULL, ?, ?)`,
      ['scan', now, now, now, now, now],
    );

    const res = await app.inject({ method: 'GET', url: '/schedulers/scan' });
    const body = res.json();
    if (
      body.data.occurrence.evidenceState === 'ok' &&
      body.data.occurrence.latest &&
      body.data.occurrence.latest.status === 'completed' &&
      body.data.occurrence.latest.runId === 'occ-run-1'
    ) {
      pass('GET /schedulers/scan reports occurrence.evidenceState "ok" with the real most-recent scheduler_occurrences row');
    } else {
      fail(`GET /schedulers/scan occurrence unexpected after insert: ${JSON.stringify(body.data.occurrence)}`);
    }

    const listRes = await app.inject({ method: 'GET', url: '/schedulers' });
    const listBody = listRes.json();
    const scanEntry = listBody.data.schedulers.find((s) => s.name === 'scan');
    if (scanEntry.occurrence.evidenceState === 'ok' && scanEntry.occurrence.latest.status === 'completed') {
      pass('GET /schedulers (list) carries the same occurrence contract as GET /schedulers/:name');
    } else {
      fail(`GET /schedulers list occurrence unexpected: ${JSON.stringify(scanEntry.occurrence)}`);
    }
  }

  {
    // Story #41 / Task #50: occurrence.latest.failureClass — structured class of a failed run.
    const db = getDriver();
    const t0 = new Date(Date.now() + 60_000).toISOString();
    await db.exec(
      `INSERT INTO scheduler_occurrences (job_key, scheduled_for, status, started_at, finished_at, duration_ms, run_id, exit_code, error_message, failure_class, log_ref, created_at, updated_at)
       VALUES (?, ?, 'failed', ?, ?, 900, 'occ-fail-1', 10, 'invalid_grant: Token has been expired or revoked.', 'auth_invalid_grant', NULL, ?, ?)`,
      ['gmail-intake', t0, t0, t0, t0, t0],
    );
    const failed = (await app.inject({ method: 'GET', url: '/schedulers/gmail-intake' })).json().data.occurrence.latest;
    const completed = (await app.inject({ method: 'GET', url: '/schedulers/scan' })).json().data.occurrence.latest;
    if (
      failed.failureClass === 'auth_invalid_grant' &&
      failed.status === 'failed' &&
      failed.exitCode === 10 &&
      failed.errorMessage === 'invalid_grant: Token has been expired or revoked.' &&
      failed.runId === 'occ-fail-1' &&
      completed.status === 'completed' &&
      completed.failureClass === null
    ) {
      pass('occurrence.latest.failureClass is populated for a failed occurrence and null for a completed one, other fields unchanged');
    } else {
      fail(`failureClass payload unexpected: ${JSON.stringify({ failed, completed })}`);
    }
    const list = (await app.inject({ method: 'GET', url: '/schedulers' })).json().data;
    const gi = (list.schedulers ?? list).find?.((e) => e.name === 'gmail-intake');
    if (gi && gi.occurrence.latest.failureClass === 'auth_invalid_grant') {
      pass('GET /schedulers (list) exposes the same failureClass');
    } else {
      fail(`list failureClass unexpected: ${JSON.stringify(gi)}`);
    }
    await db.exec("DELETE FROM scheduler_occurrences WHERE run_id = 'occ-fail-1'");
  }

  {
    // DB read failure on the occurrence table must be a real error, never
    // silently downgraded to "no_evidence" — Task #517's explicit Do Not.
    const db = getDriver();
    await db.exec('ALTER TABLE scheduler_occurrences RENAME TO scheduler_occurrences_unreadable');
    const res = await app.inject({ method: 'GET', url: '/schedulers/scan' });
    if (res.statusCode === 500) {
      pass('GET /schedulers/scan surfaces a real 500 when scheduler_occurrences is unreadable, never a fabricated no_evidence');
    } else {
      fail(`GET /schedulers/scan occurrence DB-failure path unexpected: ${res.statusCode} ${res.body}`);
    }
  }

  // ---------------------------------------------------------------------
  // error path — DB unreadable (dropped table) must return status "error",
  // not crash or silently report ok/no_data
  // ---------------------------------------------------------------------
  {
    const db = getDriver();
    await db.exec('ALTER TABLE sources RENAME TO sources_unreadable');
    const res = await app.inject({ method: 'GET', url: '/sources' });
    const body = res.json();
    if (body.status === 'error' && typeof body.reason === 'string') {
      pass('GET /sources returns an honest error envelope when the table is unreadable');
    } else {
      fail(`GET /sources error-path unexpected: ${JSON.stringify(body)}`);
    }
  }
} finally {
  await app.close();
  resetDbForTests();
  for (const [k, v] of [['SCOPE_DB', savedEnv.db], ['SCOPE_LOG_DIR', savedEnv.log], ['SCOPE_BACKUP_DIR', savedEnv.backup]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  releaseSandbox(sandbox);
}
