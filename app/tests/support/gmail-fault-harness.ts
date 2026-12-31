// tests/support/gmail-fault-harness.ts — reusable fault-injection harness for the
// real Gmail Intake (Taiga SCOPE Story #131).
//
// What really runs: the real child (`tsx src/gmail-intake.ts --apply`), the real
// scheduler path (claimOccurrence -> executeClaimedOccurrence -> markFinished),
// the real observability API (buildServer, same temp DB) and the real web Health
// derivation. What is faked: only Google, at the HTTPS transport, by
// tests/support/gmail-fault-preload.mjs (loaded through NODE_OPTIONS) pointing at
// a scripted local endpoint, a closed port, or a non-resolvable name.
//
// Isolation: temp PostgreSQL DB, temp master key, temp log dir, temp audit log and
// pipeline queue. A seeded FAKE token carries canary secrets so tests can prove
// nothing leaks. The real credential and app/PostgreSQL test database are never opened.
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, rmSync } from '../helpers.mjs';

const href = (...p: string[]) => pathToFileURL(join(ROOT, ...p)).href;

// ---- canaries: values that must never appear in any log / row / payload ----
export const CANARY = {
  accessToken: 'ya29.CANARY-ACCESS-TOKEN-0123456789abcdef',
  refreshToken: 'not-a-1//CANARY-REFRESH-TOKEN-0123456789abcdef',
  clientSecret: 'not-a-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789',
  clientId: 'canary-client-id-0123456789.apps.googleusercontent.com',
};

export function fakeTokenJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    token: CANARY.accessToken,
    refresh_token: CANARY.refreshToken,
    token_uri: 'https://oauth2.googleapis.com/token',
    client_id: CANARY.clientId,
    client_secret: CANARY.clientSecret,
    scopes: ['https://www.googleapis.com/auth/gmail.modify'],
    expiry: '2020-01-01T00:00:00.000Z', // long expired -> forces the refresh through the token endpoint
    ...overrides,
  });
}

// ---- scripted fake Google ----
export type Kind = 'token' | 'labels' | 'list' | 'get' | 'label-create' | 'batch-modify';
export interface Reply {
  status?: number;
  body?: unknown;
  raw?: string;
  contentType?: string;
  delayMs?: number;
  hang?: boolean; // accept the request and never answer
  destroy?: boolean; // reset the socket mid-request
  truncate?: boolean; // promise a long body, send part of it, then cut the connection
}
export type Plan = (kind: Kind, req: http.IncomingMessage) => Reply | undefined;

const HEALTHY: Record<Kind, Reply> = {
  token: { body: { access_token: 'ya29.fake-fresh-access-token-0123456789', expires_in: 3599, token_type: 'Bearer', scope: 'https://www.googleapis.com/auth/gmail.modify' } },
  labels: { body: { labels: [{ id: 'L1', name: 'Jobs' }] } },
  // A legitimate empty mailbox: Gmail omits `messages` and reports resultSizeEstimate 0.
  list: { body: { resultSizeEstimate: 0 } },
  get: { body: {} },
  'label-create': { body: { id: 'L2', name: 'Scope' } },
  'batch-modify': { status: 204, raw: '' },
};

function kindOf(req: http.IncomingMessage): Kind {
  const path = (req.url || '').split('?')[0];
  if (path.endsWith('/token')) return 'token';
  if (/\/users\/me\/labels$/.test(path)) return req.method === 'POST' ? 'label-create' : 'labels';
  if (path.endsWith('/messages/batchModify')) return 'batch-modify';
  if (/\/users\/me\/messages$/.test(path)) return 'list';
  return 'get';
}

export interface FakeGoogle {
  port: number;
  requests: { kind: Kind; method: string; url: string }[];
  setPlan(plan: Plan | null): void;
  close(): Promise<void>;
}

export async function startFakeGoogle(): Promise<FakeGoogle> {
  let plan: Plan | null = null;
  const requests: FakeGoogle['requests'] = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const kind = kindOf(req);
    requests.push({ kind, method: req.method || 'GET', url: req.url || '' });
    req.resume();
    req.on('end', () => {
      const reply = plan?.(kind, req) ?? HEALTHY[kind];
      if (reply.destroy) return void req.socket.destroy();
      if (reply.hang) return; // never answered; closed with the server
      if (reply.truncate) { res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', 'content-length': '5000' }); res.write('{"messages": [{"id": "m1"'); setTimeout(() => req.socket.destroy(), 50); return; }
      const send = () => {
        const payload = reply.raw !== undefined ? reply.raw : JSON.stringify(reply.body ?? {});
        res.writeHead(reply.status ?? 200, { 'content-type': reply.contentType ?? 'application/json' });
        res.end(payload);
      };
      reply.delayMs ? setTimeout(send, reply.delayMs) : send();
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    requests,
    setPlan: (p) => { plan = p; },
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

/** A port nothing listens on (bind, read, release) -> ECONNREFUSED. */
export async function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

// ---- sandbox ----
export interface FaultSpec {
  mode?: string; // comma list, see gmail-fault-preload.mjs
  port?: number;
  exitCode?: number;
  env?: Record<string, string>;
  args?: string[];
}

export interface Surfaces {
  row: any;
  rowCount: number;
  api: any; // /schedulers entry for gmail-intake
  health: any; // email-intake HealthIssue or undefined
  durationMs: number;
}

export interface Sandbox {
  dir: string;
  dbPath: string;
  logDir: string;
  db: any;
  app: any;
  seedToken(raw: string | null): Promise<void>;
  setEnabled(enabled: boolean): Promise<void>;
  run(fault: FaultSpec | null, opts?: { timeoutMs?: number; scheduledFor?: string }): Promise<Surfaces>;
  read(): Promise<Pick<Surfaces, 'row' | 'rowCount' | 'api' | 'health'>>; // current state, no run
  corpus(): string; // every text artifact a run can leave behind, concatenated
  cleanup(): Promise<void>;
}

const ENV_KEYS = [
  'SCOPE_DB', 'SCOPE_MASTER_KEY_PATH', 'SCOPE_LOG_DIR', 'SCOPE_PIPELINE_DB',
  'NODE_OPTIONS', 'TZ', 'SCOPE_FAULT_MODE', 'SCOPE_FAULT_PORT', 'SCOPE_FAULT_EXIT',
];

export async function createSandbox(): Promise<Sandbox> {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-fault-'));
  const dbPath = join(dir, 'scope-test');
  const masterKeyPath = join(dir, '.master-key');
  const logDir = join(dir, 'logs');
  const configPath = join(dir, 'gmail-intake.yml');
  writeFileSync(configPath, `labels: [Jobs]\nlabel_prefixes: [Jobs]\nsender_allowlist_domains: [linkedin.com]\npipeline_file: ${JSON.stringify(join(dir, 'pipeline.md'))}\n`);

  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.SCOPE_DB = dbPath;
  process.env.SCOPE_PIPELINE_DB = dbPath;
  process.env.SCOPE_MASTER_KEY_PATH = masterKeyPath;
  process.env.SCOPE_LOG_DIR = logDir;

  const { DbDriver } = await import(href('src', 'db', 'driver.ts'));
  const { claimOccurrence } = await import(href('lib', 'scheduler-occurrence-store.ts'));
  const { executeClaimedOccurrence } = await import(href('src', 'gmail-intake-scheduler.ts'));
  const { DEFAULT_POLICY } = await import(href('src', 'logger.ts'));
  const { bootstrapLiveSecrets } = await import(href('src', 'secrets-live-bootstrap.ts'));
  const { buildServer } = await import(href('src', 'observability-api', 'server.ts'));
  const { resetDbForTests } = await import(href('src', 'observability-api', 'db.ts'));
  const { buildHealthIssues } = await import(href('src', 'lib', 'operational', 'health-issues.ts'));
  process.env.TZ = 'America/New_York'; // the server/container clock is the only authority (Task #879)

  resetDbForTests();
  const db = new DbDriver(dbPath);
  await db.exec("UPDATE runtime_modules SET desired = 'on', desired_changed_at = '2020-01-01T00:00:00.000Z' WHERE module_key = 'gmail-intake'");
  const app = buildServer();
  let tick = 0;

  const sandbox: Sandbox = {
    dir, dbPath, logDir, db, app,

    async seedToken(raw) {
      const { db: secretsDb, secretStore } = await bootstrapLiveSecrets({ dbPath, masterKeyPath });
      try {
        if (raw === null) await secretsDb.exec("DELETE FROM secrets WHERE scope = 'gmail' AND key = 'token'");
        else await secretStore.putSecret('gmail', 'token', raw);
      } finally {
        await secretsDb.close();
      }
    },

    async setEnabled(enabled) {
      await db.exec('UPDATE runtime_modules SET desired = ?, desired_changed_at = ? WHERE module_key = ?', [enabled ? 'on' : 'off', new Date().toISOString(), 'gmail-intake']);
    },

    async run(fault, opts = {}) {
      const scheduledFor = opts.scheduledFor ?? new Date(Date.UTC(2026, 9, 6, 15, 0, tick++)).toISOString();
      const runId = `fault-${tick}`;
      process.env.NODE_OPTIONS = fault?.mode ? `--import=${pathToFileURL(join(ROOT, 'tests', 'support', 'gmail-fault-preload.mjs')).href}` : '';
      if (fault?.mode) process.env.SCOPE_FAULT_MODE = fault.mode; else delete process.env.SCOPE_FAULT_MODE;
      if (fault?.port) process.env.SCOPE_FAULT_PORT = String(fault.port); else delete process.env.SCOPE_FAULT_PORT;
      if (fault?.exitCode) process.env.SCOPE_FAULT_EXIT = String(fault.exitCode); else delete process.env.SCOPE_FAULT_EXIT;
      const extra = fault?.env ?? {};

      // Each run starts from the same intake state: a message processed by an earlier scenario must not mask the next one.
      await db.exec('DELETE FROM gmail_intake_processed_messages');
      await claimOccurrence(db, { jobKey: 'gmail-intake', scheduledFor, runId });
      const started = Date.now();
      try {
        await executeClaimedOccurrence(
          DEFAULT_POLICY, runId, scheduledFor,
          { bin: join(ROOT, 'node_modules', '.bin', 'tsx'), args: ['src/gmail-intake.ts', '--apply', '--config', configPath, ...(fault?.args ?? [])], env: extra },
          opts.timeoutMs,
        );
      } finally {
        process.env.NODE_OPTIONS = '';
      }
      const durationMs = Date.now() - started;

      return { ...(await sandbox.read()), durationMs };
    },

    async read() {
      const rows = await db.query('SELECT * FROM scheduler_occurrences WHERE job_key = ? ORDER BY scheduled_for DESC', ['gmail-intake']);
      const body = (await app.inject({ method: 'GET', url: '/schedulers' })).json();
      const entry = body.data.schedulers.find((s: any) => s.name === 'gmail-intake');
      const health = buildHealthIssues({ state: 'ok', data: body.data }).find((i: any) => i.id === 'email-intake');
      return { row: rows[0], rowCount: rows.length, api: entry, health };
    },

    corpus() {
      const parts: string[] = [];
      const walk = (p: string) => {
        if (!existsSync(p)) return;
        for (const name of readdirSync(p)) {
          const full = join(p, name);
          if (statSync(full).isDirectory()) walk(full);
          else if (/\.(jsonl|log|json|md|yml)$/.test(name)) parts.push(readFileSync(full, 'utf8'));
        }
      };
      walk(logDir);
      return parts.join('\n');
    },

    async cleanup() {
      await db.close();
      await app.close?.();
      resetDbForTests();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return sandbox;
}
