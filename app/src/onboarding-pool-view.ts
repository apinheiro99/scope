// Canonical operational read model for specialized onboarding worker capacity/claims.
import type { DbDriver } from "./db/driver.ts";
import { readClaimPolicy, type LaneClaim } from "./onboarding-claims.ts";
import { laneStrategy, nextActionOf, postingLaneOf } from "./onboarding-lane-read.ts";
import { MAINTENANCE_LANES, maintenanceDue, type MaintenanceLane } from "./onboarding-maintenance.ts";
import { MAINTENANCE_WORKER_CLASS, type OnboardingWorkerClass } from "./onboarding-worker-policy.ts";
import { readWorkerCapacitySnapshot } from "./onboarding-worker-capacity.ts";
import type { Group, Strategy } from "./onboarding-strategy.ts";

export interface PoolView {
  asOf: string;
  maxima: Awaited<ReturnType<typeof readWorkerCapacitySnapshot>>["maxima"];
  classes: Awaited<ReturnType<typeof readWorkerCapacitySnapshot>>["classes"];
  supervisor: { lastPassAt: string | null; state: string | null; lastError: string | null; alive: boolean };
  claimTtlSeconds: number;
  active: (LaneClaim & { workerClass: OnboardingWorkerClass; runId: number | null; phase: string | null; group: Group | null; strategy: Strategy | null; nextAction: string | null; lane: string | null; postingId: number | null })[];
  maintenance: { lane: string; workerClass: OnboardingWorkerClass; intervalHours: number; lastRunAt: string | null; nextDueAt: string | null; due: boolean; lastError: string | null; running: boolean }[];
}

export async function readSupervisorStatus(db: DbDriver, nowIso: string, opts: { fenceActive?: boolean } = {}): Promise<PoolView["supervisor"]> {
  const hb = (await db.query<{ last_run_at: string; last_result: string | null; last_error: string | null }>(
    "SELECT last_run_at,last_result,last_error FROM onboarding_maintenance_ticks WHERE lane='supervisor'"))[0];
  let state: string | null = null;
  try { state = hb?.last_result ? (JSON.parse(hb.last_result) as { state?: string }).state ?? null : null; } catch {}
  let alive = !!hb && Date.parse(nowIso) - Date.parse(hb.last_run_at) <= 5 * 60_000;
  if (opts.fenceActive) {
    state = "fenced";
    if (!alive) {
      const pid = (await db.query<{ pid: number | null }>("SELECT pid FROM runtime_module_state WHERE module_key='onboarding'").catch(() => []))[0]?.pid ?? null;
      if (pid) { try { process.kill(pid, 0); alive = true; } catch {} }
    }
  }
  return { lastPassAt: hb?.last_run_at ?? null, state, lastError: hb?.last_error ?? null, alive };
}

export async function getPoolView(db: DbDriver, nowIso: string, opts: { fenceActive?: boolean } = {}): Promise<PoolView> {
  const [claimPolicy, capacity] = await Promise.all([readClaimPolicy(db), readWorkerCapacitySnapshot(db, nowIso)]);
  const runs = await db.query<{ id: number; provider: string; phase: string }>("SELECT id,provider,phase FROM lane_discovery_runs WHERE status='running'");
  const active: PoolView["active"] = [];
  for (const claim of capacity.claims) {
    const m = /^(?:posting|retry|heavy):(\d+)$/.exec(claim.claimId);
    const postingId = m ? Number(m[1]) : null;
    const maintenance = claim.claimId.startsWith("maintenance:");
    const lane = maintenance ? null : postingId !== null ? await postingLaneOf(db, postingId) : claim.claimId;
    const run = lane ? runs.find((x) => x.provider === lane) ?? null : null;
    const strategy = lane ? await laneStrategy(db, lane, nowIso, true) : null;
    active.push({
      provider: claim.claimId, workerId: claim.workerId, claimedAt: claim.claimedAt, expiresAt: claim.expiresAt, stale: false,
      workerClass: claim.workerClass, runId: run?.id ?? null, phase: run?.phase ?? null,
      group: claim.workerClass === "execution" ? "execution" : claim.workerClass === "discovery" && !maintenance ? strategy?.group ?? "discovery" : null,
      strategy, lane, postingId, nextAction: lane && claim.workerClass === "discovery" ? await nextActionOf(db, lane, nowIso) : null,
    });
  }
  const maintenance: PoolView["maintenance"] = [];
  for (const lane of Object.keys(MAINTENANCE_LANES) as MaintenanceLane[]) {
    const m = await maintenanceDue(db, lane, nowIso);
    maintenance.push({ lane, workerClass: MAINTENANCE_WORKER_CLASS[lane], intervalHours: m.hours, lastRunAt: m.lastRunAt, nextDueAt: m.nextDueAt, due: m.due, lastError: m.lastError, running: capacity.claims.some((c) => c.claimId === lane) });
  }
  const supervisor = await readSupervisorStatus(db, nowIso, opts);
  return { asOf: nowIso, maxima: capacity.maxima, classes: capacity.classes, supervisor, claimTtlSeconds: claimPolicy.claimTtlSeconds, active, maintenance };
}
