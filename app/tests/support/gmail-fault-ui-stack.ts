// tests/support/gmail-fault-ui-stack.ts — isolated UI stack for fault-injection checks
// (Taiga SCOPE Story #131 / Task #144). NOT a test: a long-lived helper you start by hand.
//
//   node tests/support/gmail-fault-ui-stack.ts
//
// Starts, all on loopback and none touching app/PostgreSQL test database or the real services:
//   - a sandbox DB (temp dir) + scripted fake Google
//   - the observability API on :4311 over that DB
//   - a second Next dev server on :3100 (own dist dir via BUILD_DIST) proxying to :4311
//   - a control endpoint on :4399:
//       GET /run?s=<scenario name>   run one matrix scenario (real child) and return the occurrence row
//       GET /enable?on=1|0           flip the runtime-control desired state for gmail-intake (like the Observability switch does)
//       GET /state                   the API's gmail-intake entry
//       GET /quit                    stop everything and delete the sandbox
import http from 'node:http';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../helpers.mjs';
import { createSandbox, startFakeGoogle, closedPort, fakeTokenJson } from './gmail-fault-harness.ts';
import { SCENARIOS } from './gmail-fault-matrix.ts';
import { useThrowawayPrivateDir } from './private-dir.ts';

const href = (...p: string[]) => pathToFileURL(join(ROOT, ...p)).href;
useThrowawayPrivateDir(process.env, { required: true }); // the browser writes through this stack: never into the owner's folder
const g = await startFakeGoogle();
const ctx = { g, dead: await closedPort() };
const sb = await createSandbox();
const { buildServer } = await import(href('src', 'observability-api', 'server.ts'));
const api = buildServer();
await api.listen({ port: 4311, host: '127.0.0.1' });

const web = spawn(join(ROOT, 'web', 'node_modules', '.bin', 'next'), ['dev', '-p', '3100'], {
  cwd: join(ROOT, 'web'),
  env: { ...process.env, BUILD_DIST: '.next-sandbox', OBSERVABILITY_API_INTERNAL_URL: 'http://127.0.0.1:4311', NODE_OPTIONS: '' },
  stdio: 'ignore',
});

const json = (res: http.ServerResponse, body: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const control = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  try {
    if (url.pathname === '/run') {
      const s = SCENARIOS.find((x) => x.name === url.searchParams.get('s'));
      if (!s) return json(res, { error: 'unknown scenario', known: SCENARIOS.map((x) => x.name) });
      await sb.seedToken(s.token === undefined ? fakeTokenJson() : s.token);
      g.setPlan(s.plan ?? null);
      const r = await sb.run(s.fault(ctx), { timeoutMs: s.timeoutMs });
      return json(res, { row: r.row, health: r.health && { title: r.health.title, diagnosis: r.health.diagnosis, severity: r.health.severity } });
    }
    if (url.pathname === '/enable') { await sb.setEnabled(url.searchParams.get('on') === '1'); return json(res, { ok: true }); }
    if (url.pathname === '/state') { const r = await sb.read(); return json(res, { api: r.api }); }
    if (url.pathname === '/quit') {
      json(res, { bye: true });
      web.kill('SIGTERM');
      await api.close(); await g.close(); await sb.cleanup();
      process.exit(0);
    }
    return json(res, { error: 'unknown route' });
  } catch (e) {
    res.writeHead(500); res.end(String(e));
  }
});
control.listen(4399, '127.0.0.1', () => console.log('ui stack ready: web http://localhost:3100  api :4311  control :4399'));
