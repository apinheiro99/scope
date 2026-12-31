// tests/onboarding-lane-actions-api.test.ts — Taiga SCOPE Task #787 (Story #780): GET /onboarding/lane-catalog and the two approved lane
// actions are thin HTTP wrappers over the canonical owners (lane-lifecycle). Real API on an isolated temp PostgreSQL, no network.
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';
import { pathToFileURL } from 'url';
import { join } from 'path';

const sandbox = createSandbox('onboarding-lane-actions-');
const dbPath = join(sandbox, 'scope-test.db');
const prevDb = process.env.SCOPE_DB;
process.env.SCOPE_DB = dbPath;

const mod = (rel: string) => import(pathToFileURL(join(ROOT, rel)).href);
const { DbDriver } = await mod('src/db/driver.ts');
const { setOnboardingState } = await mod('tests/support/lane-state-fixture.ts');
const { ensureLane, transition } = await mod('src/lane-strategy-catalog.ts');

const check = (ok: boolean, msg: string, detail?: unknown) => (ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
try {
  const db = new DbDriver(dbPath);
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  await ensureLane(db, 'greenhouse-api');
  await ensureLane(db, 'blocked.example.org');
  await transition(db, 'blocked.example.org', 'blocked', { reason: 'external_dependency' });
  await ensureLane(db, 'gone.example.org');
  await db.close();

  const { buildServer } = await mod('src/observability-api/server.ts');
  const { resetDbForTests } = await mod('src/observability-api/db.ts');
  resetDbForTests();
  const app = buildServer();
  const rows = async () => (await app.inject({ method: 'GET', url: '/onboarding/lane-catalog' })).json().data.rows as { lane: string; lifecycle: string; actions: { action: string; available: boolean }[] }[];

  console.log('\nGET /onboarding/lane-catalog');
  const first = await app.inject({ method: 'GET', url: '/onboarding/lane-catalog' });
  const lanes = (await rows()).map((r) => r.lane);
  check(first.statusCode === 200 && first.json().status === 'ok' && lanes.includes('greenhouse-api') && lanes.includes('blocked.example.org'), 'answers 200 with one row per Catalog lane');

  console.log('\nRevalidate');
  check((await app.inject({ method: 'POST', url: '/onboarding/lanes/never.example.org/revalidate' })).statusCode === 404, 'an unknown lane is a 404 and is not created');
  check(!(await rows()).some((r) => r.lane === 'never.example.org'), 'the 404 left no lane behind');
  const rv = await app.inject({ method: 'POST', url: '/onboarding/lanes/greenhouse-api/revalidate' });
  check(rv.statusCode === 200 && rv.json().data.lifecycle === 'active', 'revalidating a compiled Adapter keeps it Active through the owner');
  const greenhouse = (await rows()).find((r) => r.lane === 'greenhouse-api');
  check(greenhouse?.lifecycle === 'active' && greenhouse.actions.find((a) => a.action === 'revalidate')?.available === false, 'the Catalog keeps compiled Adapter authority and marks Discovery revalidation unavailable');
  const bl = await app.inject({ method: 'POST', url: '/onboarding/lanes/blocked.example.org/revalidate' });
  check(bl.statusCode === 409 && /blocked/i.test(bl.json().reason), 'a Blocked lane is refused with the owner reason (409)');

  console.log('\nDelete');
  const del = await app.inject({ method: 'DELETE', url: '/onboarding/lanes/gone.example.org' });
  check(del.statusCode === 200 && del.json().data.deleted === true && !(await rows()).some((r) => r.lane === 'gone.example.org'), 'deleting a lane removes it from the Catalog');
  check((await app.inject({ method: 'DELETE', url: '/onboarding/lanes/gone.example.org' })).statusCode === 404, 'deleting it again is a 404');
  check((await app.inject({ method: 'GET', url: '/onboarding/lanes/greenhouse-api' })).statusCode === 404, 'the lane resource has no GET: reads go through /onboarding/lane-catalog');
  await app.close();
} finally {
  if (prevDb === undefined) delete process.env.SCOPE_DB; else process.env.SCOPE_DB = prevDb;
  releaseSandbox(sandbox);
}
