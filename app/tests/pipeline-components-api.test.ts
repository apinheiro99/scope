// tests/pipeline-components-api.test.ts - Taiga Story #198: GET /pipeline/components
// is the operational view of the eight canonical components. Isolated temp PostgreSQL
// (SCOPE_DB), real inserts into the migrated schema, no mocks.
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';
import { pathToFileURL } from 'url';
import { join } from 'path';

const sandbox = createSandbox('pipeline-components-test-');
const scopeDbBefore = process.env.SCOPE_DB;
process.env.SCOPE_DB = join(sandbox, 'scope-test.db');

const { buildServer } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'server.ts')).href);
const { getDriver, resetDbForTests } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'db.ts')).href);
resetDbForTests();
const app = buildServer();

const check = (ok: boolean, msg: string, detail?: unknown) =>
  ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`);
type Comp = { id: string; kind: string; enabled: boolean | null; status: string; schedulerKey: string | null; problems: string[]; metrics: { key: string; value: unknown }[] };
const view = async () => {
  const res = await app.inject({ method: 'GET', url: '/pipeline/components' });
  return res.json() as { status: string; data: { components: Comp[]; infrastructure: { id: string; name: string; status: string }[] } };
};
const by = (v: Awaited<ReturnType<typeof view>>, id: string) => v.data.components.find((c) => c.id === id)!;
const metric = (c: Comp, key: string) => c.metrics.find((m) => m.key === key)?.value;

try {
  const db = getDriver();
  const ids = ['email-intake', 'ats-source-scan', 'unified-intake-queue', 'opportunity-extraction', 'posting-enrichment', 'canonical-postings', 'opportunity-ranking', 'ats-source-discovery'];

  // fresh migrated DB: all eight exist, in pipeline order, scheduler heartbeat is Infrastructure
  {
    const v = await view();
    check(v.status === 'ok', 'endpoint answers ok on a fresh DB', v);
    check(v.data.components.map((c) => c.id).join() === ids.join(), 'the eight stages in pipeline order (the Rate Limit scheduler component is retired)', v.data.components.map((c) => c.id));
    check(v.data.infrastructure.length === 1 && v.data.infrastructure[0].id === 'scheduler-heartbeat' && v.data.infrastructure[0].name === 'Scheduler heartbeat', 'scheduler heartbeat is reported as Infrastructure');
    check(!v.data.components.some((c) => c.id === ('scheduler-heartbeat' as string)), 'scheduler heartbeat is NOT a pipeline component');
    const toggles = v.data.components.filter((c) => c.kind === "job").map((c) => c.id).sort().join();
    check(toggles === ['ats-source-discovery', 'ats-source-scan', 'email-intake', 'opportunity-ranking'].sort().join(), 'only the scheduled jobs (the four collectors/stages) can be toggled', toggles);
    for (const id of ['unified-intake-queue', 'canonical-postings', 'opportunity-extraction', 'posting-enrichment']) {
      const c = by(v, id);
      check(c.enabled === null && c.schedulerKey === null, `${id} has no enable/disable state or scheduler key`, c);
    }
    check(v.data.components.every((c) => new Set(c.metrics.map((m) => m.key)).size === c.metrics.length), 'metric keys are unique within each component (the UI keys rows by them)');
    check(by(v, 'unified-intake-queue').kind === 'store' && by(v, 'canonical-postings').kind === 'store', 'queue and canonical postings are stores');
    check(by(v, 'unified-intake-queue').status === 'ok' && metric(by(v, 'unified-intake-queue'), 'total') === 0, 'empty queue is ok with total 0');
    check(by(v, 'canonical-postings').status === 'unknown', 'no postings -> unknown, never a fake ok');
    check(by(v, 'ats-source-scan').status === 'idle' || by(v, 'ats-source-scan').enabled === true, 'a disabled job reports idle');
  }

  // desired state flows through PATCH -> view (the same row the schedulers read)
  {
    const before = by(await view(), 'ats-source-discovery').enabled;
    const patch = await app.inject({ method: 'PATCH', url: '/schedulers/discovery', payload: { enabled: !before } });
    check(patch.statusCode === 200, 'PATCH /schedulers/discovery accepted', patch.body);
    const after = by(await view(), 'ats-source-discovery');
    check(after.enabled === !before && after.status === (after.enabled ? 'unknown' : 'idle'), 'view reflects the new desired state', after);
    await app.inject({ method: 'PATCH', url: '/schedulers/discovery', payload: { enabled: before } });
  }

  // case WITH errors: failed queue item, expired lease, stranded retry, unrecognized format, ambiguous link, posting without a source
  {
    const now = '2026-10-01T00:00:00.000Z';
    const ins = `INSERT INTO intake_items (source_kind, origin_ref, provider_hint, collector, collected_at, content_type, payload_hash, status, attempts, lease_expires_at, extraction_status, created_at, updated_at) VALUES (?, ?, 'x', 'c', ?, 'text/plain', 'h', ?, 1, ?, ?, ?, ?)`;
    await db.exec(ins, ['email', 'm1', now, 'success', null, 'ok', now, now]);
    await db.exec(ins, ['email', 'm2', now, 'failed', null, null, now, now]);
    await db.exec(ins, ['email', 'm3', now, 'running', '2020-01-01T00:00:00.000Z', null, now, now]);
    await db.exec(ins, ['ats', 'a1', now, 'retry', null, null, now, now]);
    await db.exec(ins, ['email', 'm4', now, 'partial', null, 'unrecognized', now, now]);
    await db.exec(`INSERT INTO posting_enrichment_events (origin, outcome, created_at) VALUES ('email', 'ambiguous', ?), ('email', 'created', ?)`, [now, now]);
    await db.exec(`INSERT INTO postings (id, title, created_at, updated_at) VALUES (900, 'Orphan', ?, ?)`, [now, now]);

    const v = await view();
    const q = by(v, 'unified-intake-queue');
    check(q.status === 'error' && metric(q, 'failed') === 1 && metric(q, 'staleLeases') === 1 && metric(q, 'total') === 5, 'queue: failed item + expired lease -> error with exact counts', q);
    check(q.problems.length >= 3, 'queue lists each problem', q.problems);
    const x = by(v, 'opportunity-extraction');
    check(x.status === 'error' && metric(x, 'unrecognized') === 1 && metric(x, 'extractedOk') === 1 && !x.problems.some((s) => s.includes('unrecognized')), 'extraction: failure -> error; a message with no job is counted, not a problem', x);
    const e = by(v, 'posting-enrichment');
    check(e.status === 'ok' && e.problems.length === 0 && metric(e, 'ambiguous') === 1 && e.reason.includes('1 link'), 'enrichment: an undecided link is explained, not a problem', e);
    const p = by(v, 'canonical-postings');
    check(p.status === 'error' && metric(p, 'withoutSource') === 1, 'canonical postings: posting without a source -> error', p);
  }

  // superseded envelopes are history; only a gone job board is a problem, and it has a fix
  {
    const now = '2026-10-01T00:00:00.000Z';
    await db.exec(`INSERT INTO intake_items (source_kind, origin_ref, collector, collected_at, content_type, payload_hash, status, last_error, created_at, updated_at) VALUES ('ats', 'old', 'c', ?, 'text/plain', 'h', 'failed', '{"class":"superseded_run"}', ?, ?)`, [now, now, now]);
    check(metric(by(await view(), 'unified-intake-queue'), 'failed') === 1, 'a superseded envelope is not a failure');
    await db.exec(`INSERT INTO companies (id, name, created_at) VALUES (900, 'Gone', ?)`, [now]);
    for (const [board, error] of [['gone', 'HTTP 404 Not Found'], ['busy', 'HTTP 429 Too Many Requests']]) {
      await db.exec(`INSERT INTO sources (company_id, provider, board_identifier, endpoint, discovery_method, registry_status, scan_status, last_error, first_seen_at, last_seen_at) VALUES (900, 'greenhouse', ?, ?, 'manual', 'enabled', 'error', ?, ?, ?)`, [board, `https://a.example/${board}`, error, now, now]);
    }
    const s = by(await view(), 'ats-source-scan');
    check(s.fix?.id === 'disable-dead-sources' && s.problems.length === 1 && s.problems[0].startsWith('1 job board'), 'the gone board is the problem, with its fix; the rate limit retries itself', s);
    const fixed = await app.inject({ method: 'POST', url: '/sources/disable-dead' });
    const after = by(await view(), 'ats-source-scan');
    check(fixed.json().data.disabled === 1 && !after.fix && after.problems.length === 0, 'the fix turns the gone board off', fixed.body);
  }

  // failed job occurrence -> error with the failure class; completed -> ok
  {
    await db.exec(`UPDATE runtime_modules SET desired = 'on' WHERE module_key = 'gmail-intake'`);
    await db.exec(`INSERT INTO scheduler_occurrences (job_key, scheduled_for, status, started_at, finished_at, failure_class, created_at, updated_at) VALUES ('gmail-intake', '2026-10-01T00:00:00.000Z', 'failed', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:05.000Z', 'auth_expired', '2026-10-01T00:00:05.000Z', '2026-10-01T00:00:05.000Z')`);
    let c = by(await view(), 'email-intake');
    check(c.status === 'error' && c.problems.some((s) => s.includes('auth_expired')), 'failed Email Intake run -> error naming the failure class', c);
    await db.exec(`INSERT INTO scheduler_occurrences (job_key, scheduled_for, status, started_at, finished_at, created_at, updated_at) VALUES ('gmail-intake', '2026-10-01T01:00:00.000Z', 'completed', '2026-10-01T01:00:00.000Z', '2026-10-01T01:00:05.000Z', '2026-10-01T01:00:05.000Z', '2026-10-01T01:00:05.000Z')`);
    c = by(await view(), 'email-intake');
    check(c.status === 'ok', 'next completed run clears it -> ok', c);
  }
} finally {
  await app.close();
  releaseSandbox(sandbox);
  if (scopeDbBefore === undefined) delete process.env.SCOPE_DB; else process.env.SCOPE_DB = scopeDbBefore;
}
