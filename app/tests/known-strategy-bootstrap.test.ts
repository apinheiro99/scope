// tests/known-strategy-bootstrap.test.ts — ONBOARDING_THROUGHPUT_REDESIGN F4/F5.
// A fresh PostgreSQL bootstrap must restore durable adapter knowledge from the versioned manifest while
// built-in ATS capabilities remain versioned code (ADR-0023). Bootstrap must not synthesize provider_recipes:
// runtime-learned lane recipes remain operational truth, not a duplicate copy of project knowledge.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail } from './helpers.mjs';
import { bootstrap } from '../src/db/bootstrap.ts';
import { hasBuiltInCapability } from '../src/onboarding-strategy.ts';
import { promoteWithStrategy, routeOf, listVersions } from '../src/lane-strategy-catalog.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-known-strategy-bootstrap-'));
const manifestPath = join(process.cwd(), 'config', 'adapter-manifest.json');

try {
  const { db } = await bootstrap({
    dbPath: join(dir, 'scope-test'),
    masterKeyPath: join(dir, 'keys', '.master-key'),
    manifestPath,
  });

  console.log('\nversioned adapter knowledge survives an empty database');
  const families = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM adapter_families'))[0].n);
  const recipes = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM adapter_recipes'))[0].n);
  check(families === 3 && recipes === 45, 'fresh bootstrap restores all 3 adapter families and 45 versioned recipes');

  const required = ['greenhouse-pilot', 'lever-pilot', 'smartrecruiters-pilot', 'amazon-pilot', 'beesite-pilot', 'hirehive-pilot', 'taleez-pilot'];
  const names = new Set((await db.query<{ name: string }>(
    `SELECT name FROM adapter_recipes WHERE name IN (${required.map(() => '?').join(',')})`, required,
  )).map((r) => r.name));
  check(required.every((n) => names.has(n)), 'representative API-first and thin-binding recipes are present after clean bootstrap');

  console.log('\nbuilt-in ATS capabilities need no duplicated persisted recipe');
  const builtins = ['greenhouse-api', 'lever-api', 'ashby-api', 'acme.wd5.myworkdayjobs.com', 'linkedin.com'];
  check(builtins.every(hasBuiltInCapability), 'Greenhouse/Lever/Ashby/Workday/LinkedIn single-job FETCH+READ knowledge is available from versioned code');
  check(!hasBuiltInCapability('acme.oraclecloud.com') && !hasBuiltInCapability('amazon.jobs'), 'Oracle/Amazon source-scan providers are not mislabeled as single-job retrieval Adapters');
  check(Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM provider_recipes'))[0].n) === 0,
    'bootstrap creates no provider_recipes shadow copy of built-in or manifest knowledge');

  console.log('\na built-in can become the lane strategy immediately on a clean database');
  for (const lane of builtins) {
    await promoteWithStrategy(db, lane, { reason: 'clean_bootstrap_proof' });
    const versions = await listVersions(db, lane);
    check((await routeOf(db, lane)) === 'execution' && versions.length === 1 && versions[0].kind === 'builtin',
      `${lane}: built-in strategy activates directly and records one immutable version`);
  }
  check(Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM provider_recipes'))[0].n) === 0,
    'activating built-ins still does not manufacture provider_recipes');

  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
