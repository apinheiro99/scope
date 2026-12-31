// tests/support/web-stack.ts — the test-owned, hermetic stacks of the browser suites (Task #905). NOT a test: Playwright's
// `webServer` starts it (`node tests/support/web-stack.ts <mode>`) and stops it with SIGTERM.
//
//   visual     lanes and queued postings, Next dev server (tests/visual)
//   e2e        the invented staging data, the built panel (tests/staging)
//   e2e-fresh  an installation nobody set up yet (its own build: the API address is built into the panel)
//
// Everything is test-owned and on loopback: a migrated temp schema of the test database, an empty private folder, the
// observability API on a free port over both, and the web proxying to it with its own dist dir. Teardown kills the web
// child, closes the API and deletes the sandbox, on SIGTERM/SIGINT and on exit.
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../helpers.mjs';
import { createHermeticDb } from './hermetic-db.ts';
import { useThrowawayPrivateDir } from './private-dir.ts';

const MODES = {
  visual: { port: process.env.SCOPE_VISUAL_WEB_PORT ?? '3101', dist: '.next-visual', server: 'dev', build: false },
  e2e: { port: process.env.SCOPE_E2E_WEB_PORT ?? '3102', dist: '.next-e2e', server: 'start', build: true },
  'e2e-fresh': { port: process.env.SCOPE_E2E_FRESH_WEB_PORT ?? '3103', dist: '.next-e2e-fresh', server: 'start', build: true },
};
const name = process.argv[2] as keyof typeof MODES;
const mode = MODES[name];
if (!mode) throw new Error(`unknown web stack "${name}": use ${Object.keys(MODES).join(', ')}`);

const db = createHermeticDb({ prefix: `scope-${name}-web-` });
// The browser writes through this stack: never into the owner's folder. Each stack has its own, empty one, also when the caller
// already runs with a throwaway folder, which two stacks would otherwise share.
useThrowawayPrivateDir(process.env, { required: true });
const privateDir = join(db.dir, 'private');
mkdirSync(privateDir);
Object.assign(process.env, db.env, { SCOPE_PRIVATE_DIR: privateDir, SCOPE_MASTER_KEY_PATH: join(privateDir, 'secrets', 'master-key') }); // before the API module freezes its paths
const { DbDriver } = await import('../../src/db/driver.ts');
const seedDb = new DbDriver(db.path); // opening the sandbox path creates and migrates the schema; the URL in db.env only reaches it
await seedDb.ping();

// The Onboarding browser suite pages the Execution Queue (needs more than one keyset page) and filters by lane, so the temp DB owns
// 70 retrieval-queued postings across two onboarded lanes. Seeded through the real enrichment path, never by raw SQL.
if (name === 'visual') {
  const { enrichPosting } = await import('../../src/posting-enrichment.ts');
  const { setOnboardingState } = await import('./lane-state-fixture.ts');
  const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
  await setOnboardingState(seedDb, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'visual stack' });
  await setOnboardingState(seedDb, { provider: 'lever-api' }, 'onboarded', { reason: 'visual stack' });
  for (let n = 1; n <= 70; n++) {
    const url = n % 2 ? `https://boards.greenhouse.io/acme/jobs/${n}` : `https://jobs.lever.co/acme/${n}`;
    await enrichPosting(seedDb, { origin: 'ats', url, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap });
  }
}
await seedDb.close();
// The same data, written by the same command, as in staging: the journeys run unchanged against either.
if (name === 'e2e') execFileSync(process.execPath, [join(ROOT, 'src', 'staging-seed.ts')], { env: process.env, stdio: 'inherit' });

// The panel browser, as in the release but without a screen, on a free port and with a profile that goes away with the sandbox.
if (name === 'e2e') {
  const { BrowserHost } = await import('../../src/browser/host.ts');
  const { buildBrowserServer } = await import('../../src/browser/server.ts');
  const host = new BrowserHost({ profileDir: join(db.dir, 'browser-profile'), headless: true, sandbox: process.getuid?.() !== 0 });
  const browser = buildBrowserServer(host).listen(0, '127.0.0.1');
  await once(browser, 'listening');
  process.env.SCOPE_BROWSER_PORT = String((browser.address() as { port: number }).port);
}

const { buildServer } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'server.ts')).href);
const api = buildServer();
await api.listen({ port: 0, host: '127.0.0.1' }); // a free port: no collision with a developer's own API
const API_PORT = (api.server.address() as { port: number }).port;

const next = join(ROOT, 'web', 'node_modules', '.bin', 'next');
const webEnv = { ...process.env, BUILD_DIST: mode.dist, SCOPE_DEV_ORIGINS: '127.0.0.1,localhost', OBSERVABILITY_API_INTERNAL_URL: `http://127.0.0.1:${API_PORT}`, NODE_OPTIONS: '' };
// The build fixes the browser-side proxy (next.config rewrites) to this API; server-side calls read the variable at run time.
if (mode.build) execFileSync(next, ['build'], { cwd: join(ROOT, 'web'), env: webEnv, stdio: ['ignore', 2, 'inherit'] }); // a type error is printed on stdout: keep it in the runner's log

const web = spawn(next, [mode.server, '-p', mode.port], {
  cwd: join(ROOT, 'web'),
  env: webEnv,
  stdio: 'ignore', // never share Playwright's stdout pipe: a surviving child would keep it open and hang the runner
  detached: true, // own process group: next forks workers that a plain child kill would orphan
});

/** The web child and every descendant: next-server and its workers can leave the child's process group, so the group kill alone orphans them. */
function processTree(root: number): number[] {
  const pairs = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const out = [root];
  for (let i = 0; i < out.length; i++) for (const [pid, ppid] of pairs) if (ppid === out[i] && !out.includes(pid)) out.push(pid);
  return out;
}

// Teardown runs on the synchronous 'exit' event: the sandbox helper also traps SIGTERM/SIGINT and exits first, so a signal handler of ours
// would never get to run. Killing the tree is sync; the API and the temp DB die with the process / the sandbox sweep.
const killWebTree = () => {
  let tree: number[] = [web.pid!];
  try { tree = processTree(web.pid!); } catch { /* ps unavailable: fall back to the child alone */ }
  for (const pid of [...tree].reverse()) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } } // test-owned dev server; next ignores SIGTERM
};

// createHermeticDb/createSandbox owns an earlier SIGTERM listener that performs synchronous cleanup and calls process.exit().
// Node then emits `exit` even though later SIGTERM listeners are skipped. Register the child-tree cleanup here as the unconditional
// synchronous last-resort so an interrupted Playwright run can never strand Next on the fixed hermetic port.
process.on('exit', killWebTree);

let shuttingDown = false;
const shutdown = async (code: number) => {
  if (shuttingDown) return;
  shuttingDown = true;
  killWebTree();
  await api.close().catch(() => {});
  await db.dispose().catch(() => {});
  process.exit(code);
};
web.on('exit', (c) => { if (!shuttingDown) void shutdown(c ?? 1); });
process.on('SIGTERM', () => { void shutdown(0); });
process.on('SIGINT', () => { void shutdown(0); });
console.log(`${name} web stack ready: web http://127.0.0.1:${mode.port}  api :${API_PORT}  db ${db.path}`);
