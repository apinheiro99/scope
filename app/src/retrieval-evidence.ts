// src/retrieval-evidence.ts — Taiga SCOPE Task #661 (Story #614): one evidence record for every verdict the ladder reaches, so
// onboarding, re-evaluation and the Expired view cite the same thing with provenance. Pure; nothing here fetches or decides.
// Rungs, cheapest first: url (HTTP status / redirect) -> structured (provider API or JSON-LD / LinkedIn markup) -> rendered_dom
// (browser stage) -> vision (never produced here: only an ambiguous result after rendered_dom may ever ask for it).
import type { IdentityOutcome } from "./posting-identity-guard.ts";
import type { LadderStage } from "./retrieval-ladder.ts";

export type EvidenceRung = "url" | "structured" | "rendered_dom" | "vision";

export interface EvidenceRecord {
  rung: EvidenceRung;
  stage: LadderStage;
  /** The guard reason that produced the verdict (e.g. http_404_confirmed, expired_text_explicit, title_match). */
  signal: string;
  outcome: IdentityOutcome;
  httpStatus: number | null;
  finalUrl: string | null;
  /** 429, login, challenge and gate pages are never expiry evidence, whatever the rung. */
  expiryEvidence: boolean;
  /** True when the rendered DOM could not settle it and a screenshot/vision pass may be requested (never auto-run). */
  needsVision: boolean;
  /** Recipe that produced the reading (Task #662), so drift and verified-rate are measurable per recipe version. */
  recipe?: { id: number; version: number } | { fingerprint: string };
  /** What the recipe read on the page: signals shown and fields it could not find (selector missing). Evidence, never a verdict. */
  recipeReading?: { signals: string[]; missing: string[] };
  /** Head of the visible text, kept only when the verdict rests on expiry evidence: a labelled "gone" sample for recipe canaries. */
  excerpt?: string;
  /** Failure class derived from this evidence (src/recipe-diagnosis.ts); never changes the verdict. */
  diagnosis?: string;
}

const NON_EXPIRY = /429|rate_limit|bot_wall|login|challenge|gate_redirect|http_403|captcha/i;
const AMBIGUOUS = new Set(["no_title_on_page", "title_only_probable", "description_too_short", "empty_document", "company_not_found"]);

export function buildEvidence(input: { stage: LadderStage; outcome: IdentityOutcome; reason: string; httpStatus?: number | null; finalUrl?: string | null; structured?: boolean; recipe?: { id: number; version: number } | { fingerprint: string } }): EvidenceRecord {
  const { stage, outcome, reason } = input;
  const statusSignal = /^http_\d{3}/.test(reason) || reason === "expired_redirect" || reason === "request_failed";
  const rung: EvidenceRung = stage === "firefox" || stage === "webkit" ? "rendered_dom" : statusSignal && !input.structured ? "url" : "structured";
  const expiryEvidence = !NON_EXPIRY.test(reason) && (outcome === "listing_or_expired" || (outcome === "unavailable" && /^http_(404|410)/.test(reason)));
  return {
    rung, stage, signal: reason, outcome, httpStatus: input.httpStatus ?? null, finalUrl: input.finalUrl ?? null,
    expiryEvidence,
    needsVision: rung === "rendered_dom" && outcome === "unverifiable" && AMBIGUOUS.has(reason),
    ...(input.recipe ? { recipe: input.recipe } : {}),
  };
}
