// src/recipe-canary.ts — Taiga SCOPE Task #662: canary harness. Runs a candidate recipe over independent, already-captured
// samples and turns the reading into a CanaryResult for the strict promotion decision. Pure: no fetch, no database.
// A sample says what the page showed and what SCOPE already knows to be true; the recipe is judged on whether its reading
// agrees (expected signals present, expected fields found, no field missing), never on identity (the guard owns identity).
import { runRecipe, type RecipePage } from "./recipe-engine.ts";
import type { CanaryResult, RecipeSpec } from "./provider-recipe.ts";

export interface CanarySample {
  postingId: number;
  board: string | null;
  page: RecipePage;
  /** What a human or the guard already established for this page. */
  expect: { fields?: Record<string, string>; signals?: string[]; noSignals?: string[] };
}

export function runCanary(spec: RecipeSpec, samples: CanarySample[]): CanaryResult & { details: { postingId: number; problems: string[] }[] } {
  const details: { postingId: number; problems: string[] }[] = [];
  const out: CanaryResult["samples"] = samples.map((s) => {
    const run = runRecipe(spec, { id: 0, version: 0 }, s.page);
    const problems: string[] = [];
    if (!run.ok) problems.push(...run.errors);
    for (const [f, want] of Object.entries(s.expect.fields ?? {})) {
      if ((run.fields[f] ?? null) === null) problems.push(`missing:${f}`);
      else if (run.fields[f]!.toLowerCase() !== want.toLowerCase()) problems.push(`field_mismatch:${f}`);
    }
    for (const sig of s.expect.signals ?? []) if (!run.signals.includes(sig)) problems.push(`signal_absent:${sig}`);
    for (const sig of s.expect.noSignals ?? []) if (run.signals.includes(sig)) problems.push(`signal_unexpected:${sig}`);
    details.push({ postingId: s.postingId, problems });
    // A signal shown where none is expected is the dangerous direction (a false expiry): it is a guard-grade violation.
    const outcome: CanaryResult["samples"][number]["outcome"] = problems.some((p) => p.startsWith("signal_unexpected")) ? "guard_violation"
      : problems.length > 0 ? "unverifiable" : (s.expect.signals ?? []).length > 0 ? "expected_expired" : "verified";
    return { postingId: s.postingId, board: s.board, outcome, identityFalsePositive: problems.some((p) => p.startsWith("field_mismatch")) };
  });
  return { samples: out, details };
}
