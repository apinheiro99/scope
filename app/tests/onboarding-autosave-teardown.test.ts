// tests/onboarding-autosave-teardown.test.ts — Taiga SCOPE Task #745 (Story #744, Issue #743): the REAL shared autosave controller against the REAL
// PATCH /system/settings on an isolated DB. A pending valid edit survives teardown; an invalid one is still rejected by the server; no duplicate write.
import fs from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, ROOT } from './helpers.mjs';

const envBefore = { ...process.env };
const sandbox = createSandbox('autosave-teardown-');
const dbPath = join(sandbox, 'scope-test.db');
process.env.SCOPE_DB = dbPath;
process.env.SCOPE_TRACKER = join(sandbox, 'applications.md');
process.env.SCOPE_TRACKER_DB = dbPath;
process.env.SCOPE_BACKUP_DIR = join(sandbox, 'backups');
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');
process.env.SCOPE_LOG_STDOUT = '0';
const imp = (p: string) => import(pathToFileURL(join(ROOT, p)).href);
const { buildServer } = await imp('src/observability-api/server.ts');
const { getDriver, resetDbForTests } = await imp('src/observability-api/db.ts');
const { createAutosave } = await imp('web/src/lib/autosave.ts');
const check = (ok: boolean, msg: string, detail?: unknown) => (ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stored = async () => (await getDriver().query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = 'onboarding_observability.aggregation_interval_minutes'"))[0]?.value ?? null;

resetDbForTests();
getDriver();
const app = buildServer();
let writes = 0;
const save = async (interval: number) => {
  writes++;
  const r = await app.inject({ method: 'PATCH', url: '/system/settings', payload: { onboardingObservability: { aggregationIntervalMinutes: interval } } });
  return r.statusCode === 200 ? { ok: true as const, value: interval } : { ok: false as const, reason: String(r.json().reason) };
};
const make = () => createAutosave<number>({ save, onState: () => undefined, onSaved: () => undefined, debounceMs: 500 });
try {
  console.log('\npending valid edit + teardown before the 500 ms debounce');
  const a = make();
  a.edit(17);
  a.dispose();
  await a.settled();
  check(await stored() === '17' && writes === 1, 'the valid pending edit is persisted by the teardown (it used to be silently dropped), with exactly one PATCH', { stored: await stored(), writes });
  await sleep(700); await a.settled();
  check(writes === 1, 'the cleared debounce never fires a second write', { writes });

  console.log('\nin-flight request at teardown plus a newer pending edit');
  writes = 0;
  const b = createAutosave<number>({ save: async (v) => { await sleep(40); return save(v); }, onState: () => undefined, onSaved: () => undefined, debounceMs: 20 });
  b.edit(21); await sleep(30); // save(21) is out (slow transport)
  b.edit(22); b.dispose();     // newer edit, then unmount
  await sleep(200); await b.settled();
  check(await stored() === '22' && writes === 2, 'both writes happen in order and the newest value wins (serialized, stale response never applied)', { stored: await stored(), writes });

  console.log('\nserver stays authoritative on teardown');
  writes = 0;
  const c = make();
  c.edit(99); // invalid: 1..60
  c.dispose();
  await c.settled();
  check(await stored() === '22' && writes === 1, 'an invalid pending edit is rejected by the server on teardown: nothing persisted, no throw', { stored: await stored(), writes });

  console.log('\nnothing pending, nothing written');
  writes = 0;
  const d = make();
  d.dispose(); await d.settled();
  check(writes === 0 && await stored() === '22', 'teardown with no pending edit performs no write', { writes });
} finally {
  await app.close();
  resetDbForTests();
  for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k];
  Object.assign(process.env, envBefore);
  fs.rmSync(sandbox, { recursive: true, force: true });
}
