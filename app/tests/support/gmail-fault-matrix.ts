// tests/support/gmail-fault-matrix.ts — the Gmail Intake fault matrix (Taiga SCOPE
// Story #131): one definition of every injected fault and what the system must
// say about it, run family by family by tests/gmail/gmail-fault-*.test.ts.
//
// For each scenario the REAL child runs in the sandbox and the result is checked on
// every surface at once: the persisted occurrence row, GET /schedulers, the Health
// issue (the same object the Detail Modal renders), the Dashboard pill, and that no
// credential canary reached any log, row or payload.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSandbox, startFakeGoogle, closedPort, fakeTokenJson, CANARY, type FaultSpec, type FakeGoogle, type Plan, type Sandbox, type Surfaces } from './gmail-fault-harness.ts';

const href = (...p: string[]) => pathToFileURL(join(ROOT, ...p)).href;

export type Family = 'credentials' | 'network' | 'oauth-http' | 'payload' | 'process';

export interface Expect {
  status: 'failed' | 'completed';
  exit?: number;
  cls?: string | null;
  cause?: RegExp;
  /** key of DIAGNOSIS_LABELS (src/lib/operational/health-issues.ts) */
  diagnosis?: string;
  /** is "Renew email access" offered? */
  renew?: boolean;
  /** upper bound for the whole run (timeouts must be bounded) */
  maxMs?: number;
}

export interface Ctx { g: FakeGoogle; dead: number }
export interface Scenario {
  name: string;
  family: Family;
  token?: string | null; // undefined = a valid fake token
  fault: (c: Ctx) => FaultSpec | null;
  plan?: Plan | null;
  timeoutMs?: number;
  expect: Expect;
}

const redirect = (c: Ctx, extra: Partial<FaultSpec> = {}): FaultSpec => ({ mode: 'redirect', port: c.g.port, ...extra });
const oauth = (status: number, error: string, description: string): Plan => (k) => (k === 'token' ? { status, body: { error, error_description: description } } : undefined);
const apiErr = (kind: string, status: number, error: Record<string, unknown> = { code: status, message: 'injected' }): Plan => (k) => (k === kind ? { status, body: { error } } : undefined);
const list1 = { messages: [{ id: 'm1' }], resultSizeEstimate: 1 };
const withList = (getReply: Plan): Plan => (k, r) => (k === 'list' ? { body: list1 } : getReply(k, r));
const raw = (kind: string, text: string, contentType = 'application/json'): Plan => (k) => (k === kind ? { raw: text, contentType } : undefined);
const only = (kind: string, body: unknown): Plan => (k) => (k === kind ? { body } : undefined);
const providerTimeout = (ms: number) => ['--provider-timeout-ms', String(ms)];

const AUTH = { diagnosis: 'emailAuth', renew: true } as const;

export const SCENARIOS: Scenario[] = [
  // ---- credentials: absent vs present-but-unusable --------------------------------------
  { name: 'no token stored', family: 'credentials', token: null, fault: (c) => redirect(c), expect: { status: 'failed', exit: 11, cls: 'auth_missing_credentials', cause: /No Gmail token in SecretStore/, ...AUTH } },
  { name: 'token is not JSON', family: 'credentials', token: '{not json', fault: (c) => redirect(c), expect: { status: 'failed', exit: 14, cls: 'auth_malformed_credentials', cause: /not valid JSON/, ...AUTH } },
  { name: 'token is a JSON string, not an object', family: 'credentials', token: '"just a string"', fault: (c) => redirect(c), expect: { status: 'failed', exit: 14, cls: 'auth_malformed_credentials', cause: /not a JSON object/, ...AUTH } },
  { name: 'token is an empty object', family: 'credentials', token: '{}', fault: (c) => redirect(c), expect: { status: 'failed', exit: 14, cls: 'auth_malformed_credentials', cause: /refresh_token, client_id, client_secret/, ...AUTH } },
  { name: 'refresh_token missing', family: 'credentials', token: fakeTokenJson({ refresh_token: undefined }), fault: (c) => redirect(c), expect: { status: 'failed', exit: 14, cls: 'auth_malformed_credentials', cause: /refresh_token/, ...AUTH } },
  { name: 'client_id missing', family: 'credentials', token: fakeTokenJson({ client_id: undefined }), fault: (c) => redirect(c), expect: { status: 'failed', exit: 14, cls: 'auth_malformed_credentials', cause: /client_id/, ...AUTH } },
  { name: 'fields of the wrong type', family: 'credentials', token: fakeTokenJson({ refresh_token: 12345, client_id: ['x'] }), fault: (c) => redirect(c), expect: { status: 'failed', exit: 14, cls: 'auth_malformed_credentials', cause: /refresh_token, client_id/, ...AUTH } },
  { name: 'expiry is not a date', family: 'credentials', token: fakeTokenJson({ expiry: 'tomorrow-ish' }), fault: (c) => redirect(c), expect: { status: 'failed', exit: 14, cls: 'auth_malformed_credentials', cause: /expiry/, ...AUTH } },
  { name: 'SecretStore master key unusable (local dependency)', family: 'credentials', fault: (c) => redirect(c, { env: { SCOPE_MASTER_KEY_PATH: '/proc/self/not-a-key' } }), expect: { status: 'failed', exit: 21, cls: 'local_dependency', cause: /SecretStore/, diagnosis: 'localDependency', renew: false } },

  // ---- reaching the provider -------------------------------------------------------------
  { name: 'connection refused', family: 'network', fault: (c) => ({ mode: 'refuse', port: c.dead }), expect: { status: 'failed', exit: 13, cls: 'network', cause: /ECONNREFUSED/, diagnosis: 'providerUnreachable', renew: false } },
  { name: 'DNS resolution failure', family: 'network', fault: () => ({ mode: 'dns' }), expect: { status: 'failed', exit: 16, cls: 'network_dns', cause: /ENOTFOUND|EAI_AGAIN/, diagnosis: 'dnsFailure', renew: false } },
  { name: 'connection reset during token refresh', family: 'network', fault: (c) => redirect(c), plan: (k) => (k === 'token' ? { destroy: true } : undefined), expect: { status: 'failed', exit: 13, cls: 'network', cause: /ECONNRESET|socket/, diagnosis: 'providerUnreachable', renew: false } },
  { name: 'connection reset during messages.list', family: 'network', fault: (c) => redirect(c), plan: (k) => (k === 'list' ? { destroy: true } : undefined), expect: { status: 'failed', exit: 13, cls: 'network', cause: /messages\.list/, diagnosis: 'providerUnreachable', renew: false } },
  { name: 'token endpoint never answers (request timeout)', family: 'network', fault: (c) => redirect(c, { args: providerTimeout(1500) }), plan: (k) => (k === 'token' ? { hang: true } : undefined), expect: { status: 'failed', exit: 17, cls: 'timeout', cause: /timed out/, diagnosis: 'requestTimeout', renew: false, maxMs: 15000 } },
  { name: 'messages.list never answers (request timeout)', family: 'network', fault: (c) => redirect(c, { args: providerTimeout(1500) }), plan: (k) => (k === 'list' ? { hang: true } : undefined), expect: { status: 'failed', exit: 17, cls: 'timeout', cause: /messages\.list: request timed out/, diagnosis: 'requestTimeout', renew: false, maxMs: 15000 } },
  { name: 'whole run exceeds its limit (scheduler watchdog)', family: 'network', fault: (c) => redirect(c, { args: providerTimeout(600000) }), plan: (k) => (k === 'list' ? { hang: true } : undefined), timeoutMs: 4000, expect: { status: 'failed', exit: 17, cls: 'timeout', cause: /did not finish within 4s and was terminated/, diagnosis: 'requestTimeout', renew: false, maxMs: 15000 } },

  // ---- OAuth variants and HTTP failures ---------------------------------------------------
  { name: 'invalid_grant', family: 'oauth-http', fault: (c) => redirect(c), plan: oauth(400, 'invalid_grant', 'Token has been expired or revoked.'), expect: { status: 'failed', exit: 10, cls: 'auth_invalid_grant', cause: /^invalid_grant: Token has been expired or revoked\.$/, ...AUTH } },
  { name: 'invalid_client', family: 'oauth-http', fault: (c) => redirect(c), plan: oauth(401, 'invalid_client', 'The OAuth client was not found.'), expect: { status: 'failed', exit: 15, cls: 'auth_invalid_client', cause: /^invalid_client/, diagnosis: 'clientRejected', renew: false } },
  { name: 'unauthorized_client', family: 'oauth-http', fault: (c) => redirect(c), plan: oauth(400, 'unauthorized_client', 'Unauthorized'), expect: { status: 'failed', exit: 15, cls: 'auth_invalid_client', cause: /^unauthorized_client/, diagnosis: 'clientRejected', renew: false } },
  { name: 'invalid_scope', family: 'oauth-http', fault: (c) => redirect(c), plan: oauth(400, 'invalid_scope', 'Bad scope'), expect: { status: 'failed', exit: 12, cls: 'auth_other', cause: /^invalid_scope/, ...AUTH } },
  { name: 'access_denied', family: 'oauth-http', fault: (c) => redirect(c), plan: oauth(400, 'access_denied', 'Denied'), expect: { status: 'failed', exit: 12, cls: 'auth_other', cause: /^access_denied/, ...AUTH } },
  { name: 'token endpoint 429', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('token', 429), expect: { status: 'failed', exit: 18, cls: 'provider_rate_limited', cause: /HTTP 429/, diagnosis: 'rateLimited', renew: false } },
  { name: 'token endpoint 503', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('token', 503), expect: { status: 'failed', exit: 19, cls: 'provider_unavailable', cause: /HTTP 503/, diagnosis: 'providerUnavailable', renew: false } },
  { name: 'messages.list 401', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('list', 401, { code: 401, message: 'Invalid Credentials', status: 'UNAUTHENTICATED' }), expect: { status: 'failed', exit: 12, cls: 'auth_other', cause: /messages\.list: HTTP 401/, ...AUTH } },
  { name: 'messages.list 403 insufficient scope', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('list', 403, { code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED', errors: [{ reason: 'insufficientPermissions' }] }), expect: { status: 'failed', exit: 12, cls: 'auth_other', cause: /insufficientPermissions/, ...AUTH } },
  { name: 'messages.list 403 API not enabled', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('list', 403, { code: 403, message: 'Gmail API has not been used in project', errors: [{ reason: 'accessNotConfigured' }] }), expect: { status: 'failed', exit: 12, cls: 'auth_other', cause: /accessNotConfigured/, ...AUTH } },
  { name: 'messages.list 403 rate limit', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('list', 403, { code: 403, message: 'Rate Limit Exceeded', errors: [{ reason: 'rateLimitExceeded' }] }), expect: { status: 'failed', exit: 18, cls: 'provider_rate_limited', cause: /rateLimitExceeded/, diagnosis: 'rateLimited', renew: false } },
  { name: 'messages.list 429', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('list', 429), expect: { status: 'failed', exit: 18, cls: 'provider_rate_limited', cause: /messages\.list: HTTP 429/, diagnosis: 'rateLimited', renew: false } },
  { name: 'messages.list 400', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('list', 400), expect: { status: 'failed', exit: 20, cls: 'provider_error', cause: /HTTP 400/, diagnosis: 'providerResponse', renew: false } },
  { name: 'messages.list 500', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('list', 500), expect: { status: 'failed', exit: 19, cls: 'provider_unavailable', cause: /HTTP 500/, diagnosis: 'providerUnavailable', renew: false } },
  { name: 'messages.list 502', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('list', 502), expect: { status: 'failed', exit: 19, cls: 'provider_unavailable', cause: /HTTP 502/, diagnosis: 'providerUnavailable', renew: false } },
  { name: 'messages.list 503', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('list', 503), expect: { status: 'failed', exit: 19, cls: 'provider_unavailable', cause: /HTTP 503/, diagnosis: 'providerUnavailable', renew: false } },
  { name: 'messages.list body cut mid-stream', family: 'oauth-http', fault: (c) => redirect(c), plan: (k) => (k === 'list' ? { truncate: true } : undefined), expect: { status: 'failed', exit: 13, cls: 'network', cause: /messages\.list/, diagnosis: 'providerUnreachable', renew: false } },
  { name: 'second page of messages.list fails with 503', family: 'oauth-http', fault: (c) => redirect(c), plan: (() => { let n = 0; return (k) => (k === 'list' ? (n++ === 0 ? { body: { messages: [{ id: 'm1' }], resultSizeEstimate: 2, nextPageToken: 'p2' } } : { status: 503, body: { error: { code: 503, message: 'x' } } }) : undefined); })(), expect: { status: 'failed', exit: 19, cls: 'provider_unavailable', cause: /messages\.list: HTTP 503/, diagnosis: 'providerUnavailable', renew: false } },
  { name: 'labels.list fails with 500: retried, then the run fails classified (Issue #181)', family: 'oauth-http', fault: (c) => redirect(c), plan: apiErr('labels', 500), expect: { status: 'failed', exit: 19, cls: 'provider_unavailable', cause: /labels\.list: HTTP 500/, diagnosis: 'providerUnavailable', renew: false } },
  { name: 'every messages.get fails with 500', family: 'oauth-http', fault: (c) => redirect(c), plan: withList((k) => (k === 'get' ? { status: 500, body: { error: { code: 500, message: 'x' } } } : undefined)), expect: { status: 'failed', exit: 19, cls: 'provider_unavailable', cause: /all 1 message fetches failed/, diagnosis: 'providerUnavailable', renew: false } },
  { name: 'every messages.get fails with 429', family: 'oauth-http', fault: (c) => redirect(c), plan: withList((k) => (k === 'get' ? { status: 429, body: {} } : undefined)), expect: { status: 'failed', exit: 18, cls: 'provider_rate_limited', cause: /all 1 message fetches failed/, diagnosis: 'rateLimited', renew: false } },

  // ---- unexpected provider responses: never a success with invalid data -----------------
  { name: 'token endpoint returns an HTML page with 200', family: 'payload', fault: (c) => redirect(c), plan: raw('token', '<html>captive portal</html>', 'text/html'), expect: { status: 'failed', exit: 20, cls: 'provider_error', diagnosis: 'providerResponse', renew: false } },
  { name: 'token endpoint returns {}', family: 'payload', fault: (c) => redirect(c), plan: only('token', {}), expect: { status: 'failed', exit: 20, cls: 'provider_error', diagnosis: 'providerResponse', renew: false } },
  { name: 'token endpoint returns truncated JSON', family: 'payload', fault: (c) => redirect(c), plan: raw('token', '{"access_token": '), expect: { status: 'failed', exit: 20, cls: 'provider_error', diagnosis: 'providerResponse', renew: false } },
  { name: 'messages.list returns truncated JSON', family: 'payload', fault: (c) => redirect(c), plan: raw('list', '{"messages": ['), expect: { status: 'failed', exit: 20, cls: 'provider_error', cause: /not a JSON object/, diagnosis: 'providerResponse', renew: false } },
  { name: 'messages.list returns an empty body', family: 'payload', fault: (c) => redirect(c), plan: raw('list', ''), expect: { status: 'failed', exit: 20, cls: 'provider_error', cause: /not a JSON object/, diagnosis: 'providerResponse', renew: false } },
  { name: 'messages.list returns {}', family: 'payload', fault: (c) => redirect(c), plan: only('list', {}), expect: { status: 'failed', exit: 20, cls: 'provider_error', cause: /neither `messages` nor `resultSizeEstimate`/, diagnosis: 'providerResponse', renew: false } },
  { name: 'messages.list returns an HTML page with 200', family: 'payload', fault: (c) => redirect(c), plan: raw('list', '<html>error</html>', 'text/html'), expect: { status: 'failed', exit: 20, cls: 'provider_error', cause: /not a JSON object/, diagnosis: 'providerResponse', renew: false } },
  { name: 'messages.list: messages is not an array', family: 'payload', fault: (c) => redirect(c), plan: only('list', { messages: 'oops', resultSizeEstimate: 1 }), expect: { status: 'failed', exit: 20, cls: 'provider_error', cause: /not an array/, diagnosis: 'providerResponse', renew: false } },
  { name: 'messages.list: items without an id', family: 'payload', fault: (c) => redirect(c), plan: only('list', { messages: [{ nope: 1 }], resultSizeEstimate: 1 }), expect: { status: 'failed', exit: 20, cls: 'provider_error', cause: /string id/, diagnosis: 'providerResponse', renew: false } },
  { name: 'messages.get returns {}', family: 'payload', fault: (c) => redirect(c), plan: withList((k) => (k === 'get' ? { body: {} } : undefined)), expect: { status: 'failed', exit: 20, cls: 'provider_error', cause: /messages\.get: payload is not a message object/, diagnosis: 'providerResponse', renew: false } },
  { name: 'messages.get returns another message id', family: 'payload', fault: (c) => redirect(c), plan: withList((k) => (k === 'get' ? { body: { id: 'other', payload: {} } } : undefined)), expect: { status: 'failed', exit: 20, cls: 'provider_error', diagnosis: 'providerResponse', renew: false } },
  { name: 'messages.get returns truncated JSON', family: 'payload', fault: (c) => redirect(c), plan: withList((k) => (k === 'get' ? { raw: '{"id": ' } : undefined)), expect: { status: 'failed', exit: 20, cls: 'provider_error', diagnosis: 'providerResponse', renew: false } },
  { name: 'valid empty mailbox is a success (resultSizeEstimate 0, no messages)', family: 'payload', fault: (c) => redirect(c), plan: null, expect: { status: 'completed', exit: 0, cls: null } },

  // ---- our own process --------------------------------------------------------------------
  { name: 'exception inside the intake (unexpected message shape)', family: 'process', fault: (c) => redirect(c), plan: withList((k) => (k === 'get' ? { body: { id: 'm1', payload: { parts: 5 } } } : undefined)), expect: { status: 'failed', exit: 22, cls: 'internal_error', cause: /not iterable/, diagnosis: 'internalError', renew: false } },
  { name: 'uncaught exception outside every try/catch', family: 'process', fault: (c) => redirect(c, { mode: 'redirect,crash', args: providerTimeout(600000) }), plan: (k) => (k === 'token' ? { hang: true } : undefined), timeoutMs: 20000, expect: { status: 'failed', exit: 22, cls: 'internal_error', cause: /injected uncaught exception/, diagnosis: 'internalError', renew: false, maxMs: 19000 } },
  { name: 'log directory unusable (ENOTDIR): a healthy run still completes', family: 'process', fault: (c) => redirect(c, { env: { SCOPE_LOG_DIR: '/dev/null/logs' } }), plan: null, expect: { status: 'completed', exit: 0, cls: null } },
  { name: 'log directory unusable (ENOTDIR): the failure class is still recorded', family: 'process', fault: (c) => redirect(c, { env: { SCOPE_LOG_DIR: '/dev/null/logs' } }), plan: oauth(400, 'invalid_grant', 'Token has been expired or revoked.'), expect: { status: 'failed', exit: 10, cls: 'auth_invalid_grant', cause: /^invalid_grant/, ...AUTH } },
  { name: 'exit code outside the map', family: 'process', fault: () => ({ mode: 'exit', exitCode: 77 }), expect: { status: 'failed', exit: 77, cls: 'unknown', cause: /exited with code 77/ } },
  { name: 'child killed by SIGKILL', family: 'process', fault: () => ({ mode: 'sigkill' }), expect: { status: 'failed', exit: 1, cls: 'unknown', cause: /terminated by signal SIGKILL/ } },
];

export interface Run { scenario: Scenario; surfaces: Surfaces }

/** Runs one scenario and checks it on every surface; returns the list of problems (empty = all good). */
export async function checkScenario(sb: Sandbox, ctx: Ctx, s: Scenario, health: any, dash: any): Promise<{ problems: string[]; s: Surfaces }> {
  await sb.seedToken(s.token === undefined ? fakeTokenJson() : s.token);
  ctx.g.setPlan(s.plan ?? null);
  const r = await sb.run(s.fault(ctx), { timeoutMs: s.timeoutMs });
  const e = s.expect;
  const problems: string[] = [];
  const latest = r.api.occurrence.latest;
  const row = r.row;

  if (row.status !== e.status) problems.push(`row.status ${row.status} != ${e.status}`);
  if (e.exit !== undefined && row.exit_code !== e.exit) problems.push(`row.exit_code ${row.exit_code} != ${e.exit}`);
  if (e.cls !== undefined && row.failure_class !== e.cls) problems.push(`row.failure_class ${row.failure_class} != ${e.cls}`);
  if (e.cause && !e.cause.test(row.error_message ?? '')) problems.push(`row.error_message "${row.error_message}" !~ ${e.cause}`);
  if (e.maxMs !== undefined && r.durationMs > e.maxMs) problems.push(`took ${r.durationMs}ms > ${e.maxMs}ms`);
  if (row.status === 'running') problems.push('occurrence left Running');

  // API == DB row
  if (latest.status !== row.status || latest.exitCode !== row.exit_code || latest.failureClass !== row.failure_class || latest.errorMessage !== row.error_message) problems.push(`API latest differs from the row: ${JSON.stringify(latest)}`);

  // Dashboard pill and Health issue agree with the outcome
  const pill = dash.schedulerPillStatus({ state: 'ok', data: { schedulers: [r.api] } }, 'gmail-intake');
  if (e.status === 'completed') {
    if (r.health) problems.push(`Health shows an issue for a completed run: ${r.health.title}`);
    if (pill.status !== 'ok') problems.push(`Dashboard pill ${pill.status} for a completed run`);
  } else {
    if (!r.health) problems.push('Health shows no issue for a failed run (false Healthy)');
    else {
      if (pill.status !== 'error') problems.push(`Dashboard pill ${pill.status} != error`);
      if (r.health.severity !== 'error') problems.push(`Health severity ${r.health.severity} != error`);
      if (e.diagnosis && r.health.diagnosis !== health.DIAGNOSIS_LABELS[e.diagnosis]) problems.push(`Health diagnosis "${r.health.diagnosis}" != ${e.diagnosis}`);
      if (e.cls && e.cls !== 'unknown' && !r.health.matchedEvidence.includes(`failureClass: ${e.cls}`)) problems.push(`Health evidence ${JSON.stringify(r.health.matchedEvidence)} lacks failureClass: ${e.cls}`);
      const renew = r.health.actions.some((a: any) => /renew/i.test(a.label));
      if (e.renew !== undefined && renew !== e.renew) problems.push(`renew action ${renew} != ${e.renew}`);
      if (!/Gmail/.test(`${r.health.provider}`)) problems.push(`provider label not taken from the registry: ${r.health.provider}`);
    }
  }

  // No credential material anywhere a run leaves traces
  const blob = [sb.corpus(), JSON.stringify(row), JSON.stringify(r.api), JSON.stringify(r.health ?? {})].join('\n');
  for (const [name, value] of Object.entries(CANARY)) if (blob.includes(value)) problems.push(`secret canary leaked: ${name}`);
  return { problems, s: r };
}

export async function runFamily(family: Family): Promise<void> {
  const health = await import(href('src', 'lib', 'operational', 'health-issues.ts'));
  const dash = await import(href('src', 'lib', 'operational', 'dashboard-status.ts'));
  const priorTz = process.env.TZ;
  process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)
  try {
    const g = await startFakeGoogle();
    const ctx: Ctx = { g, dead: await closedPort() };
    const sb = await createSandbox();
    try {
      for (const s of SCENARIOS.filter((x) => x.family === family)) {
        const { problems, s: r } = await checkScenario(sb, ctx, s, health, dash);
        if (problems.length === 0) pass(`${s.name}: ${r.row.status} exit ${r.row.exit_code} class ${r.row.failure_class ?? '-'} | Health "${r.health?.diagnosis ?? 'no issue'}" (${r.durationMs}ms)`);
        else fail(`${s.name}: ${problems.join('; ')}`);
      }
    } finally {
      await g.close();
      await sb.cleanup();
    }
  } finally {
    if (priorTz === undefined) delete process.env.TZ; else process.env.TZ = priorTz;
  }
}
