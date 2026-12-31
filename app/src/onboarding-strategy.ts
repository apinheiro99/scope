// src/onboarding-strategy.ts — Taiga SCOPE Task #683 (Story #680): the shared PURE contracts every scheduler, read model, API,
// MCP tool and UI consumes for autonomous onboarding: the strategy resolver, the derived posting stage, the release predicate and
// the single pick order. No I/O and no clock: callers load the facts and pass them in, so the pool and the queue read model can
// never disagree. Nothing here is persisted (no onboarding_stage column); built-in capabilities are never stored as recipes.

// --- vocabulary ------------------------------------------------------------------------------------------------------------

import { compareExecutionOrder } from "./execution-order.ts";
import type { LaneTrustState } from "./lane-strategy-router.ts";

export type LaneState = LaneTrustState;
/** execution = known strategy on a trusted lane; discovery = Discovery/Recovery; none = visible but not runnable (blocked). */
export type Group = "execution" | "discovery" | "none";
export type StrategySource = "builtin" | "default" | "recipe";
export type RecipeHit = "board" | "lane";

const FAMILIES: [RegExp, string][] = [
  [/(^|\.)myworkdayjobs\.com$|^[a-z0-9-]+\.wd\d+/i, "Workday"],
  [/greenhouse/i, "Greenhouse"],
  [/lever/i, "Lever"],
  [/ashby/i, "Ashby"],
  [/oraclecloud\.com$/i, "Oracle Cloud"],
  [/icims\.com$/i, "iCIMS"],
  [/smartrecruiters/i, "SmartRecruiters"],
  [/^linkedin\.com$/i, "LinkedIn"],
  [/^amazon\.jobs$/i, "Amazon Jobs"],
  [/^jobleads\.com$/i, "JobLeads"],
];

/** Human provider family of a lane (hostname or adapter family key); null when unknown. Family is DERIVED, never a key. */
export function providerFamilyOf(lane: string): string | null {
  for (const [re, name] of FAMILIES) if (re.test(lane)) return name;
  return null;
}

/** Lanes with a built-in provider FETCH capability (known single-job API stage); never stored as recipes (ADR-0023). */
const BUILTIN_FETCH_LANES = /^(greenhouse-api|lever-api|ashby-api)$|myworkdayjobs\.com$|^linkedin\.com$/i;
export const hasBuiltInFetchCapability = (lane: string): boolean => BUILTIN_FETCH_LANES.test(lane);
export const hasBuiltInReadCapability = (lane: string): boolean => hasBuiltInFetchCapability(lane);
/** Backward-compatible name for the historical full built-in adapter contract (READ + FETCH). New routing code must use the explicit READ/FETCH predicates. */
export const hasBuiltInCapability = hasBuiltInFetchCapability;
/** Stable identity of a built-in READ capability (adapter/parser revision), the fingerprint source of a built-in lane strategy (never a display name). Bump the revision when the reusable read contract changes. */
export const BUILTIN_CAPABILITY_REVISION = 2;
export const builtInCapabilityId = (lane: string): string => `builtin:${lane}@${BUILTIN_CAPABILITY_REVISION}`;

// --- strategy resolver -----------------------------------------------------------------------------------------------------

export interface ActiveRecipeRef { id: number; version: number }

export interface StrategyInput {
  lane: string;
  board?: string | null;
  /** Active recipe for exactly (lane, board), if any. */
  boardRecipe?: ActiveRecipeRef | null;
  /** Active recipe for the lane (board ""), if any. */
  laneRecipe?: ActiveRecipeRef | null;
  /** A built-in READ capability (family/lane parser) exists for this lane. */
  builtInRead: boolean;
  /** A built-in FETCH capability (known single-job API stage) exists for this lane. */
  builtInFetch: boolean;
  laneState: LaneState;
  /** The routing decision already taken by the Lane Strategy Catalog router for this lane (Task #781). The resolver never routes on its own. */
  route: Group;
}

export interface Strategy {
  lane: string;
  board: string | null;
  family: string | null;
  /** FETCH: how the page is obtained. builtin = provider API stage, default = the generic http/firefox/webkit ladder. */
  fetch: { method: "provider-api" | "ladder"; source: "builtin" | "default" };
  /** READ: how fields are extracted. `none` = unknown strategy (needs Discovery). */
  read: { method: "recipe" | "builtin" | "none"; source: StrategySource | "none"; recipeId: number | null; version: number | null; hit: RecipeHit | null };
  laneState: LaneState;
  group: Group;
  /** True when work for this lane may be claimed now: derived from the canonical group only (group none = Blocked = visible, never runnable). */
  runnable: boolean;
}

/**
 * READ precedence: active recipe(lane,board) > active recipe(lane) > built-in read capability > none.
 * FETCH precedence: built-in family capability > default ladder. Family-level recipes do not exist (ADR-0023).
 * Group: a trusted (`onboarded`) lane with a resolved READ strategy, or any non-blocked lane with an active recipe, is Execution; everything else that can run is
 * Discovery/Recovery (pending/canary/in_review lanes, or an onboarded lane whose recipe was invalidated); blocked is `none`.
 */
export function resolveStrategy(i: StrategyInput): Strategy {
  const board = i.board ? i.board : null;
  let read: Strategy["read"];
  if (board && i.boardRecipe) read = { method: "recipe", source: "recipe", recipeId: i.boardRecipe.id, version: i.boardRecipe.version, hit: "board" };
  else if (i.laneRecipe) read = { method: "recipe", source: "recipe", recipeId: i.laneRecipe.id, version: i.laneRecipe.version, hit: "lane" };
  else if (i.builtInRead) read = { method: "builtin", source: "builtin", recipeId: null, version: null, hit: null };
  else read = { method: "none", source: "none", recipeId: null, version: null, hit: null };
  const fetch: Strategy["fetch"] = i.builtInFetch ? { method: "provider-api", source: "builtin" } : { method: "ladder", source: "default" };
  // Task #781/#838: the group is NOT decided here: the Lane Strategy Catalog router (lane-strategy-router.ts routeLane) is the single decision.
  const group: Group = i.route;
  return { lane: i.lane, board, family: providerFamilyOf(i.lane), fetch, read, laneState: i.laneState, group, runnable: group !== "none" };
}

// --- derived posting stage (V0–V9) -----------------------------------------------------------------------------------------

export const STAGES = ["V0", "V1", "V2", "V3", "V5", "V6", "V7", "V8", "V9"] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_LABEL: Record<Stage, string> = {
  V0: "Entered", V1: "Waiting", V2: "Due", V3: "In flight", V5: "Held (content)", V6: "Identity mismatch",
  V7: "Released", V8: "Expired", V9: "Deleted",
};

/** `onboarding_hold` values that describe the posting's own content/identity (the only holds that remain after the cutover). */
export const CONTENT_HOLDS = new Set(["description_insufficient", "company_noncanonical"]);

export interface StageInput {
  deleted?: boolean;
  /** onboarding_hold value or null. */
  hold: string | null;
  retry: { status: "pending" | "throttled" | "unverifiable" | "mismatch" | "expired"; retryExhausted: boolean; attemptCount: number; nextRetryAt: string | null } | null;
  /** A lane claim is active and this posting is in the claimed step. */
  inFlight?: boolean;
  /** A `retrieval_verified` event exists and no unresolved retry remains. */
  verified: boolean;
  now: string;
}

/**
 * The operational stage derived ONLY from canonical records (queue_state/hold, retrieval_retries, claims, events).
 * Legacy lane-gate holds (provider_*, board_*, migration_*, expired_*) are not content: they read as Waiting (V1), never Released.
 */
export function stageOf(s: StageInput): Stage {
  if (s.deleted) return "V9";
  if (s.retry?.status === "expired") return "V8";
  if (s.retry?.status === "mismatch") return "V6";
  if (s.hold && CONTENT_HOLDS.has(s.hold)) return "V5";
  if (s.inFlight) return "V3";
  if (s.retry) {
    if (s.hold) return "V1";
    const future = s.retry.nextRetryAt !== null && s.retry.nextRetryAt > s.now;
    if (s.retry.status === "throttled" || future) return "V1";
    // Task #705 (ADR-0072): General Intake is transient. A registered, due posting is already routed (its lane resolves to
    // Execution or Discovery), so attempt_count = 0 is NOT Intake: it is queued work (V2), ordered FIFO with the rest.
    return "V2";
  }
  if (s.hold) return "V1";
  return s.verified ? "V7" : "V0";
}

// --- release predicate -----------------------------------------------------------------------------------------------------

export interface ReleaseInput extends Omit<StageInput, "now"> {
  /** Identity guard accepted the retrieved page (no mismatch). */
  identityOk: boolean;
  /** Structured, sufficient description present. */
  structuredContent: boolean;
  /** Liveness evidence does not say the posting is gone. */
  liveness: "alive" | "unknown" | "expired";
}

/**
 * The ONE release predicate: a posting reaches the Pipeline only when retrieval resolved, identity holds, the content is
 * structured, liveness is not expired, no hold remains and no retry work is open. `onboarding_hold IS NULL` alone is not enough.
 */
export function isReleased(r: ReleaseInput): boolean {
  return !r.deleted && r.hold === null && r.retry === null && r.verified && r.identityOk && r.structuredContent && r.liveness !== "expired";
}

// --- pick order ------------------------------------------------------------------------------------------------------------

export interface PickCandidate {
  postingId: number;
  lane: string;
  group: Group;
  stage: Stage;
  /** ISO time the work became runnable / queued (aging). */
  queuedAt: string;
  /** Posting-owned next-at (ISO); runnable only when absent or <= now. */
  nextEligibleAt?: string | null;
}

export interface PickOptions { now: string }

/** Runnable = a trusted-or-discoverable group, a due/new stage and an open posting-owned next-at. Waiting/blocked remain visible only. */
export function isRunnable(c: PickCandidate, now: string): boolean {
  if (c.group === "none") return false;
  if (c.stage !== "V0" && c.stage !== "V2") return false;
  return !c.nextEligibleAt || c.nextEligibleAt <= now;
}

/**
 * Deterministic FIFO order used by BOTH the pool scheduler and queue read models.
 * Canonical readiness is decided before ordering by onboarding-readiness.ts; this helper must never create a second eligibility gate.
 */
export function pickOrder<T extends PickCandidate>(items: readonly T[], _o: PickOptions): T[] {
  return [...items].sort(compareExecutionOrder);
}
