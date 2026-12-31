// tests/provider-recipe-store.test.ts — Taiga SCOPE Task #662: v39 provider_recipes store on a throw-away database.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { createDraft, getActiveRecipe, getRecipe, rollbackRecipe, settleCanary, startCanary } from '../src/provider-recipe-store.ts';
import type { CanaryResult } from '../src/provider-recipe.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-recipes-'));
const spec = (sel: string) => ({ schemaVersion: 1, provider: 'boards.greenhouse.io', board: 'acme', steps: [{ op: 'fetch' as const }, { op: 'extract' as const, field: 'title', select: sel }] });
const clean: CanaryResult = { samples: [1, 2, 3].map((n) => ({ postingId: n, board: `b${n}`, outcome: 'verified' as const, identityFalsePositive: false })) };
const dirty: CanaryResult = { samples: [{ postingId: 1, board: 'a', outcome: 'guard_violation', identityFalsePositive: false }, ...clean.samples.slice(1)] };
try {
  const db = new DbDriver(join(dir, 'r.db'));
  const t = (n: number) => new Date(Date.UTC(2026, 9, 14, 12, n)).toISOString();

  const bad = await createDraft(db, { schemaVersion: 1, provider: 'x', steps: [{ op: 'select', eval: '1' } as never] }, 'claude', t(0));
  check(!bad.ok, 'an invalid spec never reaches the table');
  const v1 = await createDraft(db, spec('h1'), 'claude', t(1));
  const v2 = await createDraft(db, spec('h1.title'), 'claude', t(2));
  check(v1.ok && v2.ok && v1.value.version === 1 && v2.value.version === 2 && v1.value.status === 'draft', 'versions are consecutive immutable drafts per (provider, board)');

  check(!(await settleCanary(db, v1.ok ? v1.value.id : 0, clean, { recipeOnly: true }, t(3))).ok, 'a draft cannot skip the canary');
  await startCanary(db, v1.ok ? v1.value.id : 0, t(3));
  const r1 = await settleCanary(db, v1.ok ? v1.value.id : 0, clean, { recipeOnly: true }, t(4));
  check(r1.ok && r1.value.recipe.status === 'active' && r1.value.recipe.promotedBy === 'auto:strict_canary', 'a strict clean canary auto-promotes a recipe-only change');
  check((await getActiveRecipe(db, 'boards.greenhouse.io', 'acme'))?.version === 1, 'the active recipe is found by provider');

  await startCanary(db, v2.ok ? v2.value.id : 0, t(5));
  const bounced = await settleCanary(db, v2.ok ? v2.value.id : 0, dirty, { recipeOnly: true }, t(6));
  check(bounced.ok && bounced.value.recipe.status === 'draft' && !bounced.value.decision.promote && (await getActiveRecipe(db, 'boards.greenhouse.io', 'acme'))?.version === 1, 'a dirty canary returns to draft and the active version stays');

  await startCanary(db, v2.ok ? v2.value.id : 0, t(7));
  const noAuto = await settleCanary(db, v2.ok ? v2.value.id : 0, clean, { recipeOnly: false }, t(8));
  check(noAuto.ok && noAuto.value.recipe.status === 'draft', 'a non-recipe-only change is never auto-promoted');
  await startCanary(db, v2.ok ? v2.value.id : 0, t(9));
  const promoted = await settleCanary(db, v2.ok ? v2.value.id : 0, clean, { recipeOnly: true }, t(10));
  const old = await getRecipe(db, v1.ok ? v1.value.id : 0);
  check(promoted.ok && promoted.value.recipe.status === 'active' && old?.status === 'retired' && old.retiredReason === 'superseded_by_v2', 'a strict clean canary promotion retires the previous active in one step');

  const back = await rollbackRecipe(db, 'boards.greenhouse.io', 'acme', 'regression', t(11));
  const cur = await getRecipe(db, v2.ok ? v2.value.id : 0);
  check(back.ok && back.value.version === 1 && back.value.status === 'active' && cur?.status === 'retired' && cur.retiredReason === 'rollback:regression', 'rollback is immediate and auditable');
  check((await db.query("SELECT 1 FROM provider_recipes WHERE status = 'active'")).length === 1, 'never more than one active version per scope');
  check(JSON.stringify((await getRecipe(db, v1.ok ? v1.value.id : 0))!.spec) === JSON.stringify(spec('h1')), 'the spec of a version never changed');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
