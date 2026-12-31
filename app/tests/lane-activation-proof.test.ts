// tests/lane-activation-proof.test.ts — Taiga SCOPE Tasks #791/#893 (Story #780): a lane becomes Active with a recipe ONLY through the canonical
// Discovery run proof (submitted Strategy -> run -> finalized proof -> activateLaneStrategy -> Catalog version). Covers the entry
// points settleCanary (never lane), activateLaneStrategy, rollback/reactivation, and the subordinate board recipe.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { beginDiscoveryRun, ensureLane, finishDiscoveryRun, getLane, strategyFingerprint } from '../src/lane-strategy-catalog.ts';
import { activateLaneStrategy, createDraft, getActiveRecipe, rollbackRecipe, settleCanary, startCanary } from '../src/provider-recipe-store.ts';
import { submitLaneStrategy } from '../src/lane-strategy-submission.ts';
import type { RecipeSpec } from '../src/provider-recipe.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import type { CanaryResult } from '../src/provider-recipe.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-lane-activation-'));
const NOW = '2026-10-19T12:00:00.000Z';
const clean: CanaryResult = { samples: [1, 2, 3].map((n) => ({ postingId: n, board: null, outcome: 'verified' as const, identityFalsePositive: false })) };
const spec = (lane: string, sel: string, board?: string) => ({ schemaVersion: 1, provider: lane, ...(board ? { board } : {}), steps: [{ op: 'extract' as const, field: 'title', pattern: sel }] });
try {
  const db = new DbDriver(join(dir, 'a.db'));
  const lifecycle = async (lane: string) => (await getLane(db, lane))?.lifecycle ?? null;
  // A submitted Strategy and a Discovery run on it exactly as the orchestrator opens it: the Strategy fingerprint on the run row, then the Catalog run identity.
  const submitAndRun = async (lane: string, sel: string) => {
    await ensureLane(db, lane, NOW);
    const sp = spec(lane, sel);
    const sub = await submitLaneStrategy(db, lane, sp, 'test', NOW);
    if (!sub.ok) throw new Error(sub.error);
    await db.query("UPDATE lane_discovery_runs SET status = 'completed', finished_at = ? WHERE provider = ? AND status = 'running'", [NOW, lane]);
    const id = Number((await db.query<{ id: number }>("INSERT INTO lane_discovery_runs (provider, status, phase, rung_index, ladder, created_at, updated_at, strategy_fingerprint) VALUES (?, 'running', 'ladder', 0, '[]', ?, ?, ?) RETURNING id", [lane, NOW, NOW, sub.fingerprint]))[0].id);
    return { sp: sp as unknown as RecipeSpec, fp: sub.fingerprint, proof: await beginDiscoveryRun(db, lane, id, NOW), id };
  };
  const L = 'jobs.acme.example';

  console.log('\nsettleCanary never activates a lane-level recipe');
  const C = 'jobs.canary.example';
  const d = await createDraft(db, spec(C, 'h0'), 'scope:discovery', NOW);
  await startCanary(db, d.ok ? d.value.id : 0, NOW);
  const settled = await settleCanary(db, d.ok ? d.value.id : 0, clean, { recipeOnly: true }, NOW);
  check(!settled.ok && (await getActiveRecipe(db, C, '')) === null && (await lifecycle(C)) !== 'active', 'a clean canary on a lane-level recipe cannot activate it (refused, nothing Active, lane not Active)');

  console.log('\nactivateLaneStrategy needs the canonical run proof of THAT Strategy');
  const run1 = await submitAndRun(L, 'h1');
  const stale = await activateLaneStrategy(db, run1.sp, NOW, { runId: run1.proof.runId + 999, epoch: run1.proof.epoch });
  check(!stale.ok && (await getActiveRecipe(db, L, '')) === null, 'a proof that is not the lane\'s current run activates nothing');
  const fin1 = await finishDiscoveryRun(db, L, run1.proof, NOW, 'proved');
  check(fin1.applied && fin1.proved && fin1.fingerprint === run1.fp, 'the run is finalized proving exactly the submitted Strategy fingerprint');
  const act1 = await activateLaneStrategy(db, run1.sp, NOW, run1.proof);
  await setOnboardingState(db, { provider: L }, 'onboarded', { reason: 'canary_ladder_clean', proof: run1.proof });
  const v1 = (await db.query<{ proof_run_id: number | null; fingerprint: string }>('SELECT v.proof_run_id, v.fingerprint FROM lane_strategy_versions v JOIN lane_strategy_catalog c ON c.current_version_id = v.id WHERE c.lane = ?', [L]))[0];
  check(act1.ok && (await lifecycle(L)) === 'active' && v1?.proof_run_id === run1.id && v1.fingerprint === strategyFingerprint({ kind: 'recipe', lane: L, specJson: JSON.stringify(run1.sp) }), 'with the run-bound proof the lane is Active on a Catalog version bound to that run and fingerprint');

  console.log('\nrollback to an old fingerprint needs fresh proof');
  const run2 = await submitAndRun(L, 'h2');
  await finishDiscoveryRun(db, L, run2.proof, NOW, 'proved');
  await activateLaneStrategy(db, run2.sp, NOW, run2.proof);
  await setOnboardingState(db, { provider: L }, 'onboarded', { reason: 'canary_ladder_clean', proof: run2.proof });
  check((await getActiveRecipe(db, L, ''))?.version === 2 && (await lifecycle(L)) === 'active', 'v2 is Active through its own proof (v1 was superseded and invalidated)');
  const back = await rollbackRecipe(db, L, '', 'regression', NOW);
  check(back.ok && back.value.version === 1 && (await lifecycle(L)) === 'revalidating', 'rollback returns the v1 recipe but the lane is held in Revalidating: the old fingerprint needs fresh proof, it does not go Active by rollback');

  console.log('\nboard recipe stays subordinate');
  const B = 'jobs.board.example';
  const bd = await createDraft(db, spec(B, 'hb', 'acme'), 'scope:discovery', NOW);
  await startCanary(db, bd.ok ? bd.value.id : 0, NOW);
  const bs = await settleCanary(db, bd.ok ? bd.value.id : 0, clean, { recipeOnly: true }, NOW);
  check(bs.ok && bs.value.decision.promote && bs.value.recipe.status === 'active' && (await getActiveRecipe(db, B, 'acme')) !== null && (await lifecycle(B)) !== 'active', 'a board recipe may auto-promote, but it never makes the lane Active');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
