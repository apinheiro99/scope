// src/onboarding-run-action.ts — the governed "run / continue onboarding" action (Taiga SCOPE Story #615, PO decision via
// GPT 2026-10-14). It advances ONE orchestrator step of ONE provider lane, exactly what the orchestrator process would do:
// same single-owner rule, same persisted checkpoints. It never fetches directly: the step is executed by the provider-scoped retrieval worker.
// The step runs in the background of the API process (it can take minutes at lane pace); progress is the persisted checkpoint in lane_discovery_runs/steps
// (the old GET /onboarding/runs surface was removed in Task #786). One step per provider at a time (in-process lock); a second process is protected by the UNIQUE
// (run_id, seq) checkpoint.
import type { DbDriver } from "./db/driver.ts";
import { advanceLane, type OrchestratorDeps } from "./onboarding-orchestrator.ts";
import { getLane } from "./lane-strategy-catalog.ts";

export type RunActionResult =
  | { kind: "accepted"; provider: string }
  | { kind: "busy"; provider: string }
  | { kind: "refused"; reason: "unknown_lane" | "invalid_provider" };

export type StepExecutor = OrchestratorDeps["execute"];

const running = new Set<string>();
let executorOverride: StepExecutor | null = null;
let onSettled: ((provider: string, outcome: unknown) => void) | null = null;

/** Test seam: replaces the real retrieval executor and observes the end of a background step. */
export function setRunActionTestHooks(h: { execute?: StepExecutor | null; settled?: ((provider: string, outcome: unknown) => void) | null }): void {
  if (h.execute !== undefined) executorOverride = h.execute;
  if (h.settled !== undefined) onSettled = h.settled;
}

async function realExecutor(dbPath: string, prefix: string): Promise<StepExecutor> {
  // Loaded on demand: the retrieval executors (browser stages) are not needed by any other API route.
  const { runDiscoveryStep } = await import("./retrieval-retry-run.ts");
  return async ({ mode, capacityLimit, runId, stepSeq, lanes, postingIds, strategy, onAttempt }) => runDiscoveryStep(dbPath, `${prefix}-r${runId}s${stepSeq}`, { mode, capacityLimit, lanes, postingIds, strategy, onAttempt });
}

export async function requestOnboardingStep(db: DbDriver, dbPath: string, provider: string): Promise<RunActionResult> {
  const name = provider.trim();
  if (!name || name.length > 200) return { kind: "refused", reason: "invalid_provider" };
  if (!(await getLane(db, name))) return { kind: "refused", reason: "unknown_lane" };
  if (running.has(name)) return { kind: "busy", provider: name };
  running.add(name);
  void (async () => {
    let outcome: unknown = null;
    try {
      const execute = executorOverride ?? (await realExecutor(dbPath, `api-onboarding-${Date.now().toString(36)}`));
      outcome = await advanceLane({ db, now: () => new Date(), execute }, name);
    } catch (e) {
      outcome = { action: "error", message: e instanceof Error ? e.message : String(e) };
    } finally {
      running.delete(name);
      onSettled?.(name, outcome);
    }
  })();
  return { kind: "accepted", provider: name };
}
