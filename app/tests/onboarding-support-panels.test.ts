// tests/onboarding-support-panels.test.ts — Taiga SCOPE Task #692 (Story #681): Providers & Boards, Strategy Catalog and Lane
// Throttling read contracts share one resolver, keep fetch/read orthogonal with Recipe as a subtype, label in_review as Recovering,
// show pacing from the Catalog runtime or a labeled default, and report health n/a below the minimum sample. Throw-away DB, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { readStrategyCatalog } from '../src/onboarding-support-panels.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-panels-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const NOW = '2026-10-14T12:00:00.000Z';
try {
  const db = new DbDriver(join(dir, 'p.db'));
  const post = async (url: string, n: number) => {
    const id = (await enrichPosting(db, { origin: 'ats', url, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
    await db.query("UPDATE retrieval_retries SET next_retry_at = '2026-10-14T00:00:00.000Z', attempt_count = 1 WHERE posting_id = ?", [id]);
    return id;
  };
  await post('https://boards.greenhouse.io/acme/jobs/1', 1);
  await post('https://boards.greenhouse.io/acme/jobs/2', 2);
  await post('https://review.example.org/job/3', 3);
  await post('https://unknown.example.org/job/4', 4);
  await db.query('UPDATE postings SET onboarding_hold = NULL');
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  await setOnboardingState(db, { provider: 'review.example.org' }, 'in_review', { reason: 'canary_stopped' });
  await setOnboardingState(db, { provider: 'blocked.example.org' }, 'blocked', { reason: 'security_quarantine' });

  console.log('\nStrategy Catalog');
  const cat = await readStrategyCatalog(db, NOW);
  const gh = cat.rows.find((r) => r.lane === 'greenhouse-api' && r.board === null)!;
  check(gh.group === 'execution' && cat.rows.find((r) => r.lane === 'unknown.example.org' && r.board === null)?.group === 'discovery', 'group follows the resolver (kept from the removed Providers & Boards panel)');
  check(gh.strategy.fetch.method === 'provider-api' && gh.strategy.read.method === 'builtin' && gh.strategy.recipe === null, 'fetch and read are separate axes; built-in is not a recipe');
  const unk = cat.rows.find((r) => r.lane === 'unknown.example.org')!;
  check(unk.strategy.read.method === 'none' && unk.group === 'discovery' && unk.strategy.label === 'Unknown', 'unknown read strategy stays visible as Discovery');
  check(gh.health.state === 'n/a', 'health is n/a with an insufficient sample');

} finally {
  rmSync(dir, { recursive: true, force: true });
}
