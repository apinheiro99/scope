// src/provider-recipe.ts — Taiga SCOPE Task #662 (Story #614): declarative provider/board recipes. Pure; no I/O.
// A recipe is DATA validated against a closed vocabulary of engine primitives. It can describe how to read a page and which
// signals it shows; it can never carry code or touch the central guards (identity, liveness, trust, rate limit).
// Lifecycle: draft -> canary -> active -> retired. A candidate version is immutable; promotion is a pure decision over a canary result.

export const RECIPE_SCHEMA_VERSION = 1;
export const RECIPE_PRIMITIVES = ["fetch", "select", "extract", "normalize", "compare", "signal", "render", "fingerprint"] as const;
export type RecipePrimitive = (typeof RECIPE_PRIMITIVES)[number];
export const RECIPE_STATUSES = ["draft", "canary", "active", "retired"] as const;
export type RecipeStatus = (typeof RECIPE_STATUSES)[number];

export interface RecipeStep { op: RecipePrimitive; [key: string]: unknown }
export interface RecipeSpec { schemaVersion: number; provider: string; board?: string; steps: RecipeStep[] }

// Keys that would turn data into behavior or reach the guards: rejected anywhere in a step, at any depth.
const FORBIDDEN_KEY = /^(script|code|eval|function|exec|command|guard|guards|policy|override|bypass|relax|threshold_guard)$/i;
const MAX_STEPS = 64;
const MAX_STRING = 2000;

export interface RecipeValidation { ok: boolean; errors: string[] }

function scan(v: unknown, path: string, errors: string[], depth = 0): void {
  if (depth > 8) { errors.push(`${path}: nested too deep`); return; }
  if (typeof v === "string") { if (v.length > MAX_STRING) errors.push(`${path}: string too long`); return; }
  if (Array.isArray(v)) { v.forEach((x, i) => scan(x, `${path}[${i}]`, errors, depth + 1)); return; }
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (FORBIDDEN_KEY.test(k)) errors.push(`${path}.${k}: forbidden key (recipes are declarative data; guards are not configurable)`);
      scan(x, `${path}.${k}`, errors, depth + 1);
    }
  }
}

export function validateRecipe(spec: unknown): RecipeValidation {
  const errors: string[] = [];
  const s = spec as Partial<RecipeSpec> | null;
  if (!s || typeof s !== "object") return { ok: false, errors: ["spec must be an object"] };
  if (s.schemaVersion !== RECIPE_SCHEMA_VERSION) errors.push(`schemaVersion must be ${RECIPE_SCHEMA_VERSION}`);
  if (typeof s.provider !== "string" || s.provider.trim() === "") errors.push("provider is required");
  if (s.board !== undefined && (typeof s.board !== "string" || s.board.trim() === "")) errors.push("board must be a non-empty string when present");
  if (!Array.isArray(s.steps) || s.steps.length === 0) errors.push("steps must be a non-empty array");
  else if (s.steps.length > MAX_STEPS) errors.push(`steps exceeds ${MAX_STEPS}`);
  else s.steps.forEach((st, i) => {
    if (!st || typeof st !== "object" || !(RECIPE_PRIMITIVES as readonly string[]).includes((st as RecipeStep).op)) {
      errors.push(`steps[${i}].op must be one of ${RECIPE_PRIMITIVES.join("|")}`);
      return;
    }
    if ((st as RecipeStep).op === "fingerprint") {
      const f = st as RecipeStep;
      if (typeof f.signature !== "string" || f.signature === "") errors.push(`steps[${i}].signature is required`);
      if (typeof f.threshold !== "number" || f.threshold <= 0 || f.threshold > 1) errors.push(`steps[${i}].threshold must be in (0,1]`);
      if (f.image !== undefined || f.base64 !== undefined || f.screenshot !== undefined) errors.push(`steps[${i}]: screenshots/base64 are never stored in a recipe`);
    }
    scan(st, `steps[${i}]`, errors);
  });
  return { ok: errors.length === 0, errors };
}

/**
 * Task #893: the schema of a LANE Strategy is the subset the canonical reader actually executes (recipe-engine.runRecipe): `extract` (field + jsonPath|pattern) and
 * `signal` (name + contains|pattern), at least one extract. Anything else is rejected, never accepted-and-ignored. Board recipes keep the full vocabulary.
 */
export function validateLaneStrategy(spec: unknown): RecipeValidation {
  const base = validateRecipe(spec);
  if (!base.ok) return base;
  const s = spec as RecipeSpec;
  const errors: string[] = [];
  if (s.board) errors.push("a lane Strategy has no board");
  s.steps.forEach((st, i) => {
    if (st.op === "extract") {
      if (typeof st.field !== "string" || st.field === "") errors.push(`steps[${i}].field is required`);
      if (typeof st.jsonPath !== "string" && typeof st.pattern !== "string") errors.push(`steps[${i}] needs jsonPath or pattern`);
    } else if (st.op === "signal") {
      if (typeof st.name !== "string" || st.name === "") errors.push(`steps[${i}].name is required`);
      if (typeof st.contains !== "string" && typeof st.pattern !== "string") errors.push(`steps[${i}] needs contains or pattern`);
    } else errors.push(`steps[${i}].op '${st.op}' is not executed for a lane Strategy (supported: extract, signal)`);
  });
  if (!s.steps.some((st) => st.op === "extract")) errors.push("a lane Strategy needs at least one extract step (its own success contract)");
  return { ok: errors.length === 0, errors };
}

const NEXT: Record<RecipeStatus, RecipeStatus[]> = { draft: ["canary", "retired"], canary: ["draft", "active", "retired"], active: ["retired"], retired: [] };
export const canTransition = (from: RecipeStatus, to: RecipeStatus): boolean => NEXT[from].includes(to);

export interface CanaryResult {
  /** Distinct postings, ideally across distinct boards, that the candidate was run against. */
  samples: { postingId: number; board: string | null; outcome: "verified" | "expected_expired" | "mismatch" | "unverifiable" | "guard_violation"; identityFalsePositive: boolean }[];
}
export interface PromotionDecision { promote: boolean; reason: string }

export const CANARY_MIN_SAMPLES = 3;

/**
 * Strict, deterministic. Auto-promotion needs: a recipe-only change (no new engine primitive, no policy/guard semantics),
 * at least CANARY_MIN_SAMPLES independent postings, zero guard violations and identity false positives, and every sample
 * settled as verified or expected_expired. Anything else stays for a human.
 */
export function decidePromotion(c: CanaryResult, change: { recipeOnly: boolean }): PromotionDecision {
  if (!change.recipeOnly) return { promote: false, reason: "needs_human_review: not a recipe-only change" };
  const ids = new Set(c.samples.map((s) => s.postingId));
  if (ids.size < CANARY_MIN_SAMPLES) return { promote: false, reason: `insufficient_samples: ${ids.size}/${CANARY_MIN_SAMPLES}` };
  if (c.samples.some((s) => s.outcome === "guard_violation" || s.identityFalsePositive)) return { promote: false, reason: "guard_violation_or_false_positive" };
  if (c.samples.some((s) => s.outcome !== "verified" && s.outcome !== "expected_expired")) return { promote: false, reason: "canary_not_clean" };
  return { promote: true, reason: "strict_canary_passed" };
}

export type VisualDecision =
  | { action: "use_as_signal"; reason: string }
  | { action: "full_flow"; reason: string; reonboard: boolean }
  | { action: "ignore"; reason: string };

/**
 * A fingerprint is visual evidence/cache, never a permanent identity (PO + GPT 2026-10-14). A stable match is a signal; a miss
 * never creates a new fingerprint and never concludes expired: it returns to the full flow (structured/HTML -> rendered DOM ->
 * fingerprint -> Vision when ambiguous) and flags layout drift for re-onboarding. Stronger contradictory evidence wins.
 */
export function decideVisual(input: { similarity: number | null; threshold: number; structuredContradicts: boolean }): VisualDecision {
  if (input.structuredContradicts) return { action: "ignore", reason: "contradicted_by_structured_evidence" };
  if (input.similarity === null) return { action: "full_flow", reason: "no_fingerprint_comparison", reonboard: false };
  if (input.similarity >= input.threshold) return { action: "use_as_signal", reason: "stable_match" };
  return { action: "full_flow", reason: "below_threshold_layout_drift", reonboard: true };
}
