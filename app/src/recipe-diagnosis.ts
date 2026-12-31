// src/recipe-diagnosis.ts — Taiga SCOPE Task #662: why a retrieval did not verify, in the four classes the PO asked to tell apart
// without anyone reading HTML: selector missing, identity divergence, expired, challenge/rate limit. Pure; reads evidence only.
// A diagnosis never changes a verdict and never writes a recipe: a selector_missing result is the trigger for a DRAFT proposal
// that a canary must validate (suggest-only for AI/vision).
import type { EvidenceRecord } from "./retrieval-evidence.ts";

export type Diagnosis = "ok" | "expired" | "identity_divergence" | "challenge_or_rate_limit" | "selector_missing" | "unknown";

const CHALLENGE = /429|rate_limit|bot_wall|login|challenge|gate_redirect|http_403|captcha|blocked/i;
const DIVERGENCE = new Set(["other_job_id", "title_contradicts", "company_contradicts", "title_mismatch", "company_mismatch"]);

export function diagnose(e: Pick<EvidenceRecord, "outcome" | "signal" | "httpStatus" | "expiryEvidence" | "recipeReading">): { diagnosis: Diagnosis; basis: string } {
  if (e.outcome === "verified") return { diagnosis: "ok", basis: e.signal };
  if (CHALLENGE.test(e.signal) || e.outcome === "rate_limited" || e.outcome === "blocked" || e.httpStatus === 429) return { diagnosis: "challenge_or_rate_limit", basis: e.signal };
  if (e.expiryEvidence) return { diagnosis: "expired", basis: e.signal };
  if (e.outcome === "mismatch" || DIVERGENCE.has(e.signal)) return { diagnosis: "identity_divergence", basis: e.signal };
  if ((e.recipeReading?.missing.length ?? 0) > 0) return { diagnosis: "selector_missing", basis: `missing:${e.recipeReading!.missing.join(",")}` };
  return { diagnosis: "unknown", basis: e.signal };
}
