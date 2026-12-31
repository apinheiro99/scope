// tests/lane-strategy-runner.test.ts — Taiga SCOPE Task #893: the CANONICAL execution path (runDiscoveryStep -> retrieval-retry-run.runOnce -> retrieval-ladder -> worker) executes
// the exact submitted Strategy spec; the Strategy's OWN reading is part of its proof (generic identity verification alone proves nothing); lane schema = executable subset;
// lane draft/canary is structurally impossible; daemon and the governed manual run hand the same Strategy request to the same adapter; one fingerprint owner.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { ensureLane, strategyFingerprint } from '../src/lane-strategy-catalog.ts';
import { submitLaneStrategy } from '../src/lane-strategy-submission.ts';
import { runDiscoveryStep } from '../src/retrieval-retry-run.ts';
import { evaluate } from '../src/onboarding-orchestrator.ts';
import { strategyAttemptSucceeded, runRecipe } from '../src/recipe-engine.ts';
import { validateLaneStrategy, RECIPE_SCHEMA_VERSION, type RecipeSpec } from '../src/provider-recipe.ts';
import { createDraft, startCanary, settleCanary } from '../src/provider-recipe-store.ts';
import { specFingerprint } from '../src/strategy-fingerprint.ts';
import { requestOnboardingStep, setRunActionTestHooks } from '../src/onboarding-run-action.ts';
import { advanceLane } from '../src/onboarding-orchestrator.ts';
import { laneSpec } from './support/lane-recipe-fixture.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-lane-strategy-runner-'));
const LANE = 'gen.example.org';
const NOW = '2026-10-26T00:00:00.000Z';
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const description = 'You will build and operate the distributed platform that powers our hiring products, working with product and design every week. '.repeat(6);
const html = (n: number) => `<html><head><title>Role ${n} - Acme</title><script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'JobPosting', title: `Role ${n}`, description, hiringOrganization: { '@type': 'Organization', name: 'Acme' }, identifier: { '@type': 'PropertyValue', value: String(n) } })}</script></head><body><h1>Role ${n}</h1><p>${description}</p></body></html>`;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown) => {
  const url = String(input instanceof Request ? input.url : input);
  const n = Number(url.match(/\/(\d+)(?:\?|$)/)?.[1] ?? 1);
  return new Response(html(n), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
}) as typeof fetch;

async function world(name: string) {
  const dbPath = join(dir, `${name}.db`);
  const db = new DbDriver(dbPath);
  await ensureLane(db, LANE, NOW);
  const ids: number[] = [];
  for (let i = 1; i <= 1; i++) ids.push((await enrichPosting(db, { origin: 'ats', url: `https://${LANE}/${i}`, provider: 'x', company: 'Acme', title: `Role ${i}`, snapshot: snap })).postingId!);
  return { db, dbPath, ids };
}
const strategyOf = async (db: DbDriver, spec: RecipeSpec) => { const r = await submitLaneStrategy(db, LANE, spec, 'test', NOW); if (!r.ok) throw new Error(r.error); return { fingerprint: r.fingerprint, spec }; };
const latestEvidence = async (db: DbDriver, id: number) => {
  const e = (await db.query<{ evidence: string | null }>("SELECT evidence FROM liveness_events WHERE posting_id = ? AND code = 'retrieval_verified' ORDER BY id DESC LIMIT 1", [id]))[0]?.evidence;
  return e ? JSON.parse(e) : null;
};

try {
  console.log('\ncanonical path executes the exact submitted spec: its own reading satisfies the contract');
  {
    const w = await world('pos');
    const strategy = await strategyOf(w.db, { schemaVersion: RECIPE_SCHEMA_VERSION, provider: LANE, steps: [{ op: 'extract', field: 'title', pattern: '(Role \\d+)' }] });
    await runDiscoveryStep(w.dbPath, 'pos-r1s1', { lanes: [LANE], postingIds: w.ids, strategy }, { noWait: true });
    const ev = await Promise.all(w.ids.map((id) => latestEvidence(w.db, id)));
    check(ev.every((e) => e && e.recipe?.fingerprint === strategy.fingerprint && e.recipeReading && e.recipeReading.missing.length === 0), 'every posting was read by THAT spec (evidence names the fingerprint, nothing missing)');
    check(ev.every((e) => strategyAttemptSucceeded(e, strategy.fingerprint)), 'the deterministic success contract holds on the Discovery evidence');
    const res = await evaluate(w.db, LANE, w.ids, strategy.fingerprint);
    check(res.every((r) => r.verdict === 'verified'), 'with the Strategy fingerprint the postings count as verified');
    await w.db.close();
  }

  console.log('\nidentity guard verifies but the Strategy itself fails: it is NOT proved');
  {
    const w = await world('neg');
    const strategy = await strategyOf(w.db, { schemaVersion: RECIPE_SCHEMA_VERSION, provider: LANE, steps: [{ op: 'extract', field: 'req', pattern: 'REQ-(\\d+)' }] });
    await runDiscoveryStep(w.dbPath, 'neg-r1s1', { lanes: [LANE], postingIds: w.ids, strategy }, { noWait: true });
    const generic = await evaluate(w.db, LANE, w.ids);
    check(generic.every((r) => r.verdict === 'verified'), 'the generic identity verification succeeded for every posting (the guard truth is untouched)');
    const ev = await Promise.all(w.ids.map((id) => latestEvidence(w.db, id)));
    check(ev.every((e) => e?.recipe?.fingerprint === strategy.fingerprint && e.recipeReading?.missing.includes('req')) && ev.every((e) => !strategyAttemptSucceeded(e, strategy.fingerprint)), 'but the submitted Strategy found nothing it asked for (req missing): its success contract fails');
    const res = await evaluate(w.db, LANE, w.ids, strategy.fingerprint);
    check(res.every((r) => r.verdict === 'failed' && r.detail === 'strategy_reading_failed'), 'with the Strategy fingerprint every posting is a Strategy failure, never a proof');
    await w.db.close();
  }

  console.log('\nno submitted Strategy: no fingerprint is attributed (active-recipe resolver unchanged)');
  {
    const w = await world('none');
    await runDiscoveryStep(w.dbPath, 'none-r1s1', { lanes: [LANE], postingIds: w.ids }, { noWait: true });
    const ev = await latestEvidence(w.db, w.ids[0]);
    check(ev && ev.recipe === undefined, 'without an injected Strategy the evidence carries no recipe attribution');
    await w.db.close();
  }

  console.log('\nlane Strategy schema = the executable subset');
  const bad = (steps: unknown[]) => !validateLaneStrategy({ schemaVersion: RECIPE_SCHEMA_VERSION, provider: LANE, steps }).ok;
  const E = { op: 'extract', field: 'f', pattern: 'x' };
  check(!bad([E]) && !bad([E, { op: 'signal', name: 's', contains: 'x' }]) && !bad([{ op: 'extract', field: 'f', jsonPath: 'a.b' }, { op: 'signal', name: 's', pattern: 'x' }]), 'extract (pattern|jsonPath) and signal (contains|pattern) are accepted');
  check(['fetch', 'select', 'normalize', 'compare', 'render'].every((op) => bad([E, { op }])) && bad([E, { op: 'fingerprint', signature: 'x', threshold: 0.5 }]), 'primitives nobody executes (fetch/select/normalize/compare/render/fingerprint) are rejected for a lane Strategy');
  check(bad([{ op: 'signal', name: 's', contains: 'x' }]) && bad([{ op: 'extract' }]) && bad([{ op: 'extract', field: 'f' }]), 'a Strategy needs a real extract (field + jsonPath|pattern): its own success contract');
  const page = { text: 'Req REQ-42 here. This job is no longer available', json: { a: { b: 'VAL' } } };
  const r = runRecipe({ schemaVersion: 1, provider: LANE, steps: [{ op: 'extract', field: 'req', pattern: 'REQ-(\\d+)' }, { op: 'extract', field: 'j', jsonPath: 'a.b' }, { op: 'extract', field: 'gone', pattern: 'NOPE' }, { op: 'signal', name: 'exp', contains: 'no longer available' }, { op: 'signal', name: 'rx', pattern: 'here\\.' }] }, { fingerprint: 'f' }, page);
  check(r.fields.req === '42' && r.fields.j === 'VAL' && r.missing.join() === 'gone' && r.signals.join() === 'exp,rx', 'each accepted primitive has real execution semantics (extract by pattern/jsonPath, missing reported, signal by contains/pattern)');

  console.log('\nlane draft/canary is structurally impossible; board lifecycle intact');
  {
    const w = await world('life');
    const lane = await createDraft(w.db, laneSpec(LANE), 'x', NOW);
    check(!lane.ok && lane.error === 'lane_strategy_has_no_draft_lifecycle', 'createDraft refuses a boardless (lane) spec');
    await w.db.query("INSERT INTO provider_recipes (provider, board, version, status, spec_json, schema_version, created_by, created_at, updated_at) VALUES (?, '', 1, 'draft', '{}', 1, 't', ?, ?)", [LANE, NOW, NOW]);
    const id = Number((await w.db.query<{ id: number }>("SELECT id FROM provider_recipes WHERE board = ''"))[0].id);
    const canary = await startCanary(w.db, id, NOW);
    check(!canary.ok && canary.error === 'lane_strategy_has_no_draft_lifecycle', 'startCanary refuses a lane-level row');
    const settled = await settleCanary(w.db, id, { samples: [1, 2, 3].map((n) => ({ postingId: n, board: null, outcome: 'verified' as const, identityFalsePositive: false })) }, { recipeOnly: true }, NOW);
    check(!settled.ok, 'settleCanary never activates a lane-level row');
    const board = await createDraft(w.db, { ...laneSpec(LANE), board: 'acme' }, 'x', NOW);
    check(board.ok && board.value.status === 'draft', 'a BOARD draft is still created normally');
    await w.db.close();
  }

  console.log('\none fingerprint owner');
  {
    const spec = laneSpec(LANE);
    check(strategyFingerprint({ kind: 'recipe', lane: LANE, specJson: JSON.stringify(spec) }) === specFingerprint(JSON.stringify(spec)) && specFingerprint('{"b":1,"a":2}') === specFingerprint('{"a":2,"b":1}'), 'the catalog fingerprint is the canonical owner (key-order independent)');
  }

  console.log('\nDiscovery is unpaced: both daemon and manual run use the same fast adapter');
  {
    const w = await world('yield');
    const second = (await enrichPosting(w.db, { origin: 'ats', url: `https://${LANE}/2`, provider: 'x', company: 'Acme', title: 'Role 2', snapshot: snap })).postingId!;
    const strategy = await strategyOf(w.db, { schemaVersion: RECIPE_SCHEMA_VERSION, provider: LANE, steps: [{ op: 'extract', field: 'title', pattern: '(Role \\d+)' }] });
    const t0 = Date.now();
    const first = await runDiscoveryStep(w.dbPath, 'yield-r1s1', { lanes: [LANE], postingIds: [...w.ids, second], strategy });
    const afterFirst = Number((await w.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM retrieval_retries WHERE posting_id = ANY(?)', [[...w.ids, second]]))[0]?.n ?? 0);
    const secondPass = await runDiscoveryStep(w.dbPath, 'yield-r1s2', { lanes: [LANE], postingIds: [...w.ids, second], strategy });
    const remaining = Number((await w.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM retrieval_retries WHERE posting_id = ANY(?)', [[...w.ids, second]]))[0]?.n ?? 0);
    check(Date.now() - t0 < 10_000 && first.attempted === 1 && afterFirst === 1 && secondPass.attempted === 1 && remaining === 0, 'Discovery adds no lane spacing: provider concurrency serializes the proof postings, and the next pass runs immediately');
    const adapter = readFileSync(new URL('../src/retrieval-retry-run.ts', import.meta.url), 'utf8');
    const daemonSrc = readFileSync(new URL('../src/onboarding-orchestrator-run.ts', import.meta.url), 'utf8');
    const manualSrc = readFileSync(new URL('../src/onboarding-run-action.ts', import.meta.url), 'utf8');
    check(/mode: req\.mode \?\? "discovery"/.test(adapter) && /minSpacingMs: \(_host: string\) => 0/.test(adapter) && !/noWait/.test(daemonSrc) && !/noWait/.test(manualSrc), 'the shared adapter owns zero-spacing Discovery; callers only classify mode and may cancel');
    await w.db.close();
  }

  console.log('\ndaemon and the governed manual run hand the identical Strategy request to the same adapter');
  {
    const w = await world('manual');
    const strategy = await strategyOf(w.db, laneSpec(LANE));
    const daemon: { strategy?: { fingerprint: string; spec: unknown } }[] = [];
    await advanceLane({ db: w.db, now: () => new Date(), log: () => undefined, execute: async (req: { strategy?: { fingerprint: string; spec: unknown } }) => { daemon.push(req); } } as never, LANE);
    const manual: { strategy?: { fingerprint: string; spec: unknown } }[] = [];
    await new Promise<void>((resolve) => {
      setRunActionTestHooks({ execute: (async (req: { strategy?: { fingerprint: string; spec: unknown } }) => { manual.push(req); }) as never, settled: () => resolve() });
      void w.db.query("UPDATE lane_discovery_runs SET status = 'stopped', stop_reason = 'test_reset', finished_at = ? WHERE provider = ? AND status = 'running'", [NOW, LANE]).then(() => requestOnboardingStep(w.db, w.dbPath, LANE));
    });
    setRunActionTestHooks({ execute: null, settled: null });
    check(daemon.length === 1 && manual.length === 1 && daemon[0].strategy?.fingerprint === strategy.fingerprint && JSON.stringify(daemon[0].strategy) === JSON.stringify(manual[0].strategy), 'the orchestrator path and POST /onboarding/run pass the identical Strategy {fingerprint, spec}');
    const src = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    check(src('onboarding-run-action.ts').includes('runDiscoveryStep') && src('onboarding-orchestrator-run.ts').includes('runDiscoveryStep') && !/\{[^}]*\brunOnce\b[^}]*\}\s*(=|from)[^;]*retrieval-retry-run/.test(src('onboarding-run-action.ts') + src('onboarding-orchestrator-run.ts')), 'both callers go through the one runDiscoveryStep adapter (no second runOnce call site for Discovery steps)');
    await w.db.close();
  }
} finally {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
}
