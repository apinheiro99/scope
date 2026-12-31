// src/recipe-engine.ts — Taiga SCOPE Task #662: generic, pure interpreter of a validated recipe over a captured page.
// It reads text/JSON that was already fetched by the governed lane; it never fetches, never decides identity and never touches
// the guards. Output is evidence (fields + signals) tagged with the recipe id/version so verified-rate and drift are measurable.
import { type RecipeSpec, validateRecipe } from "./provider-recipe.ts";

export interface RecipePage { text: string; json?: unknown }
/** Attribution of a declarative reading: an active versioned recipe {id,version}, or a submitted lane Strategy {fingerprint} (Task #893: no recipe row exists for it). */
export type RecipeRef = { id: number; version: number } | { fingerprint: string };
export interface RecipeRun {
  ok: boolean;
  errors: string[];
  recipe: RecipeRef;
  fields: Record<string, string | null>;
  /** Names of the signals the page shows (e.g. expired_text_explicit). A signal is evidence, never a verdict. */
  signals: string[];
  /** Fields a step asked for and could not find: "selector missing" diagnosis, distinct from identity divergence or expiry. */
  missing: string[];
}

function jsonPath(root: unknown, path: string): string | null {
  let cur: unknown = root;
  for (const part of path.split(".").filter(Boolean)) {
    if (cur === null || typeof cur !== "object") return null;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === "string" || typeof cur === "number" ? String(cur) : null;
}

function regexOf(pattern: unknown): RegExp | null {
  if (typeof pattern !== "string" || pattern.length > 300) return null;
  try { return new RegExp(pattern, "i"); } catch { return null; }
}

/**
 * Task #893: the deterministic attempt-success contract of a submitted Strategy on ONE posting: the Discovery evidence names this exact Strategy fingerprint
 * and its own reading ran and found every field it extracts (nothing missing). Generic identity verification alone never satisfies it.
 */
export function strategyAttemptSucceeded(evidence: { recipe?: unknown; recipeReading?: { missing: string[] } } | null | undefined, fingerprint: string): boolean {
  const ref = evidence?.recipe as { fingerprint?: string } | undefined;
  return ref?.fingerprint === fingerprint && !!evidence?.recipeReading && evidence.recipeReading.missing.length === 0;
}

export function runRecipe(spec: RecipeSpec, ref: RecipeRef, page: RecipePage): RecipeRun {
  const v = validateRecipe(spec);
  const out: RecipeRun = { ok: v.ok, errors: [...v.errors], recipe: ref, fields: {}, signals: [], missing: [] };
  if (!v.ok) return out;
  for (const step of spec.steps) {
    if (step.op === "extract" && typeof step.field === "string") {
      let value: string | null = null;
      if (typeof step.jsonPath === "string") value = jsonPath(page.json, step.jsonPath);
      else {
        const re = regexOf(step.pattern);
        const m = re ? re.exec(page.text) : null;
        value = m ? (m[1] ?? m[0]).trim() : null;
      }
      out.fields[step.field] = value;
      if (value === null) out.missing.push(step.field);
    } else if (step.op === "signal" && typeof step.name === "string") {
      const hit = typeof step.contains === "string" ? page.text.toLowerCase().includes(step.contains.toLowerCase()) : (regexOf(step.pattern)?.test(page.text) ?? false);
      if (hit) out.signals.push(step.name);
    }
    // fetch / select / normalize / compare / render / fingerprint are executed by the governed lane, not by this reader.
  }
  return out;
}
