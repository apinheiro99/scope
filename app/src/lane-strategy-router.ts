// src/lane-strategy-router.ts — Taiga SCOPE Task #781 (Story #780): the ONE function that decides Discovery vs Execution.
// Pure: no I/O and no clock. The lane's catalog row (src/lane-strategy-catalog.ts) is the only input; family and board never
// route. resolveStrategy().group delegates here, so there is no second decision anywhere.

export const LIFECYCLES = ["discovery", "active", "revalidating", "blocked"] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];
export type StrategyKind = "builtin" | "recipe";
/** execution = known strategy on a trusted lane; discovery = Discovery/Recovery; none = visible but not runnable (blocked). */
export type Route = "execution" | "discovery" | "none";

export interface LaneView {
  lifecycle: Lifecycle;
  strategyKind: StrategyKind | null;
}

export class LaneInvariantError extends Error {}

/**
 * Unknown lane (no row) or Revalidating -> Discovery; Active with a usable strategy -> Execution; Blocked -> none.
 * Active without a usable strategy is invalid: the catalog CHECK makes it unstorable, so seeing it means corruption.
 */
export function routeLane(view: LaneView | null): Route {
  if (!view) return "discovery";
  switch (view.lifecycle) {
    case "discovery":
    case "revalidating":
      return "discovery";
    case "blocked":
      return "none";
    case "active":
      if (view.strategyKind === null) throw new LaneInvariantError("active lane without a usable strategy");
      return "execution";
  }
}

/** Presentation vocabulary of a lane's trust, DERIVED from the Catalog row (never stored, never a routing input). */
export type LaneTrustState = "pending" | "canary" | "onboarded" | "in_review" | "blocked";

/** Active -> onboarded; Revalidating -> in_review; Blocked -> blocked; Discovery -> canary while a Discovery run is in flight, else pending. */
export function laneTrustState(lifecycle: Lifecycle, runInFlight: boolean): LaneTrustState {
  switch (lifecycle) {
    case "active": return "onboarded";
    case "revalidating": return "in_review";
    case "blocked": return "blocked";
    case "discovery": return runInFlight ? "canary" : "pending";
  }
}
