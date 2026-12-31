// Canonical read model of specialized worker capacity (ADR-0093, STD-0006).
import type { DbDriver } from "./db/driver.ts";
import { readInFlightItems } from "./runtime-control/store.ts";
import { ONBOARDING_WORKER_CLASSES, readOnboardingWorkerMaxima, workerClassForClaimKey, type OnboardingWorkerClass, type OnboardingWorkerMaxima } from "./onboarding-worker-policy.ts";

export interface CapacityClaim {
  claimId: string;
  workerId: string;
  workerClass: OnboardingWorkerClass;
  /** Stable logical worker slot inside its class, parsed from the canonical worker id suffix `-<class>-wN`. */
  slot: number;
  claimedAt: string;
  expiresAt: string;
}
export interface CapacityDispatch {
  workerId: string;
  workerClass: OnboardingWorkerClass;
  slot: number;
}
export interface WorkerClassCapacity { max: number; active: number; dispatching: number; free: number; overCapacity: number }
export interface WorkerCapacitySnapshot {
  asOf: string;
  maxima: OnboardingWorkerMaxima;
  classes: Record<OnboardingWorkerClass, WorkerClassCapacity>;
  claims: CapacityClaim[];
  /** Backend-observed dequeue/claim transitions that have not produced a persisted claim yet. */
  dispatches: CapacityDispatch[];
}

function workerIdentity(id: string): { workerClass: OnboardingWorkerClass; slot: number } | null {
  const m = /-(execution|discovery|heavy|retry)-w(\d+)$/.exec(id);
  if (!m) return null;
  const slot = Number(m[2]);
  return Number.isInteger(slot) && slot > 0 ? { workerClass: m[1] as OnboardingWorkerClass, slot } : null;
}

function dispatchClass(id: string): OnboardingWorkerClass | null {
  return workerIdentity(id)?.workerClass ?? null;
}

export function projectWorkerClassCapacity(
  maxima: OnboardingWorkerMaxima,
  claims: CapacityClaim[],
  dispatches: CapacityDispatch[],
): Record<OnboardingWorkerClass, WorkerClassCapacity> {
  const classes = {} as Record<OnboardingWorkerClass, WorkerClassCapacity>;
  for (const kind of ONBOARDING_WORKER_CLASSES) {
    const classClaims = claims.filter((c) => c.workerClass === kind);
    const active = classClaims.length;
    const activeWorkers = new Set(classClaims.map((c) => c.workerId));
    const pendingDispatch = dispatches.filter((d) => d.workerClass === kind && !activeWorkers.has(d.workerId)).length;
    const dispatching = Math.min(pendingDispatch, Math.max(0, maxima[kind] - active));
    classes[kind] = {
      max: maxima[kind], active, dispatching,
      free: Math.max(0, maxima[kind] - active - dispatching),
      overCapacity: Math.max(0, active - maxima[kind]),
    };
  }
  return classes;
}

export async function readWorkerCapacitySnapshot(db: DbDriver, nowIso: string): Promise<WorkerCapacitySnapshot> {
  const maxima = await readOnboardingWorkerMaxima(db);
  const rows = await db.query<{ provider: string; worker_id: string; claimed_at: string; expires_at: string }>(
    "SELECT provider,worker_id,claimed_at,expires_at FROM onboarding_lane_claims WHERE expires_at > ? ORDER BY provider", [nowIso]);
  const claims: CapacityClaim[] = rows.map((r) => {
    const identity = workerIdentity(r.worker_id);
    // A worker occupies its own seat, whichever queue it is helping.
    const workerClass = identity?.workerClass ?? workerClassForClaimKey(r.provider);
    return {
      claimId: r.provider,
      workerId: r.worker_id,
      workerClass,
      slot: identity?.slot ?? 0,
      claimedAt: r.claimed_at,
      expiresAt: r.expires_at,
    };
  });
  const dispatchItems = (await readInFlightItems(db, "onboarding", new Date(nowIso))).filter((i) => i.kind === "dispatch");
  const dispatches: CapacityDispatch[] = [];
  for (const item of dispatchItems) {
    const identity = workerIdentity(item.id);
    const kind = dispatchClass(item.id);
    if (!kind || !identity || identity.workerClass !== kind) continue;
    dispatches.push({ workerId: item.id.replace(/^dispatch:/, ""), workerClass: kind, slot: identity.slot });
  }
  const classes = projectWorkerClassCapacity(maxima, claims, dispatches);
  return { asOf: nowIso, maxima, classes, claims, dispatches };
}
