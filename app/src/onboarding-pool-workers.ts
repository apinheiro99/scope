// persistence-role: read-model — specialized onboarding worker view (ADR-0093).
// Queue/backlog truth belongs exclusively to onboarding-queues.ts. This module owns only worker-capacity presentation.
import type { DbDriver } from "./db/driver.ts";
import { laneStrategies, postingLaneOf } from "./onboarding-lane-read.ts";
import { onboardingScopeOf } from "./onboarding-eligibility-store.ts";
import { listSteps } from "./onboarding-orchestrator.ts";
import { providerFamilyOf, type Strategy } from "./onboarding-strategy.ts";
import { readWorkerCapacitySnapshot, type WorkerCapacitySnapshot } from "./onboarding-worker-capacity.ts";
import { ONBOARDING_WORKER_CLASSES, workerClassForClaimKey, type OnboardingWorkerClass } from "./onboarding-worker-policy.ts";

export type WorkerSlotState = "idle" | "dispatching" | "starting" | "running" | "waiting";
export interface WorkerSlotView { slot: number; state: WorkerSlotState; workerId: string | null; claimId: string | null }
export interface WorkerSlotOverlay extends WorkerSlotView { workerClass: OnboardingWorkerClass }
export interface WorkerProgress { done: number; total: number; percent: number; basis: string }
export interface WorkerBase {
  claimId: string;
  workerId: string;
  workerClass: OnboardingWorkerClass;
  slot: number;
  workType: "posting" | "lane" | "maintenance";
  lane: string | null;
  family: string | null;
  strategy: { label: string; fetch: Strategy["fetch"]; read: Strategy["read"]; laneState: Strategy["laneState"] } | null;
  status: Exclude<WorkerSlotState, "idle" | "dispatching" | "waiting">;
  claimedAt: string;
  expiresAt: string;
  claimAgeSeconds: number;
  heartbeatAt: string | null;
  runId: number | null;
}

export interface RetrievalWorker extends WorkerBase {
  currentPostingId: number | null;
  method: string | null;
  methodAt: string | null;
  lease: { owner: string; expiresAt: string } | null;
  progress: null;
}
export type ExecutionWorker = RetrievalWorker;
export type HeavyWorker = RetrievalWorker;
export type RetryWorker = RetrievalWorker;

export interface DiscoveryWorker extends WorkerBase {
  step: { phase: string | null; seq: number | null; rungSize: number | null; rung: number | null; rungs: number | null };
  attemptState: string;
  progress: WorkerProgress | null;
  currentPostingId: number | null;
  method: string | null;
  methodAt: string | null;
  cycle: { attempted: number; conclusive: number };
  pendingPostings: number;
}

export interface PoolWorkers {
  asOf: string;
  classes: WorkerCapacitySnapshot["classes"];
  maxima: WorkerCapacitySnapshot["maxima"];
  slots: Record<OnboardingWorkerClass, WorkerSlotView[]>;
  execution: ExecutionWorker[];
  discovery: DiscoveryWorker[];
  heavy: HeavyWorker[];
  retry: RetryWorker[];
}

const strategyLabel = (s: Strategy): string => {
  const fetch = s.fetch.method === "provider-api" ? "API" : "HTTP";
  return s.read.method === "recipe" ? `${fetch} · Recipe v${s.read.version}` : s.read.method === "builtin" ? `${fetch} · Built-in` : "Unknown";
};

export function projectWorkerSlots(
  maxima: WorkerCapacitySnapshot["maxima"],
  dispatches: WorkerCapacitySnapshot["dispatches"],
  overlays: readonly WorkerSlotOverlay[] = [],
): Record<OnboardingWorkerClass, WorkerSlotView[]> {
  const slots = Object.fromEntries(ONBOARDING_WORKER_CLASSES.map((kind) => [kind,
    Array.from({ length: maxima[kind] }, (_, i): WorkerSlotView => ({ slot: i + 1, state: "idle", workerId: null, claimId: null })),
  ])) as Record<OnboardingWorkerClass, WorkerSlotView[]>;
  const set = (kind: OnboardingWorkerClass, value: WorkerSlotView): void => {
    if (!slots[kind][value.slot - 1]) return;
    slots[kind][value.slot - 1] = value;
  };
  for (const d of dispatches) set(d.workerClass, { slot: d.slot, state: "dispatching", workerId: d.workerId, claimId: null });
  for (const o of overlays) set(o.workerClass, { slot: o.slot, state: o.state, workerId: o.workerId, claimId: o.claimId });
  return slots;
}

const postingIdOf = (key: string): number | null => {
  const m = /^(?:posting|retry|heavy):(\d+)$/.exec(key);
  return m ? Number(m[1]) : null;
};

async function methodOf(db: DbDriver, postingId: number | null) {
  if (postingId === null) return { method: null as string | null, at: null as string | null, lease: null as { owner: string; expiresAt: string } | null };
  const row = (await db.query<{ current_method: string | null; current_method_at: string | null; lease_owner: string | null; lease_expires_at: string | null }>(
    "SELECT current_method,current_method_at,lease_owner,lease_expires_at FROM retrieval_retries WHERE posting_id=?", [postingId]))[0];
  return {
    method: row?.current_method ?? null,
    at: row?.current_method_at ?? null,
    lease: row?.lease_owner && row.lease_expires_at ? { owner: row.lease_owner, expiresAt: row.lease_expires_at } : null,
  };
}

export async function getPoolWorkers(db: DbDriver, nowIso: string, shared: { capacity?: WorkerCapacitySnapshot } = {}): Promise<PoolWorkers> {
  const capacity = shared.capacity ?? await readWorkerCapacitySnapshot(db, nowIso);
  const runs = await db.query<{ id: number; provider: string; phase: string; rung_index: number; ladder: string; updated_at: string }>(
    "SELECT id,provider,phase,rung_index,ladder,updated_at FROM lane_discovery_runs WHERE status='running'");
  const postingCounts = new Map<string, number>();
  for (const row of await db.query<{ provider: string; n: number }>("SELECT provider,COUNT(*)::int AS n FROM retrieval_retries WHERE status IN ('pending','throttled') GROUP BY provider")) {
    const lane = onboardingScopeOf(`https://${row.provider}/`).provider;
    postingCounts.set(lane, (postingCounts.get(lane) ?? 0) + row.n);
  }

  const laneNames = new Set<string>();
  const resolved = new Map<string, { lane: string | null; postingId: number | null }>();
  for (const claim of capacity.claims) {
    const postingId = postingIdOf(claim.claimId);
    const lane = claim.claimId.startsWith("maintenance:") ? null : postingId !== null ? await postingLaneOf(db, postingId) : claim.claimId;
    resolved.set(claim.claimId, { lane, postingId });
    if (lane) laneNames.add(lane);
  }
  const strategies = await laneStrategies(db, [...laneNames]);

  // Stable slot identity comes from configured class maxima; ephemeral Runtime Control dispatches and persisted claims only overlay state.
  // `waiting` is part of the backend contract but is intentionally not synthesized from queue backlog: ADR-0095 waiting work owns no worker.
  const slotOverlays: WorkerSlotOverlay[] = [];
  const overlaySlot = (workerClass: OnboardingWorkerClass, slot: number, state: WorkerSlotState, workerId: string, claimId: string): void => {
    slotOverlays.push({ workerClass, slot, state, workerId, claimId });
  };

  const execution: ExecutionWorker[] = [], discovery: DiscoveryWorker[] = [], heavy: HeavyWorker[] = [], retry: RetryWorker[] = [];
  for (const claim of capacity.claims) {
    const workerClass = workerClassForClaimKey(claim.claimId);
    const { lane, postingId } = resolved.get(claim.claimId)!;
    const maintenance = claim.claimId.startsWith("maintenance:");
    const strategy = lane ? strategies.get(lane) ?? null : null;
    const run = lane ? runs.find((r) => r.provider === lane) ?? null : null;
    const base: Omit<WorkerBase, "status"> = {
      claimId: claim.claimId, workerId: claim.workerId, workerClass, slot: claim.slot,
      workType: maintenance ? "maintenance" : postingId !== null ? "posting" : "lane",
      lane, family: lane ? providerFamilyOf(lane) : null,
      strategy: workerClass === "heavy" ? null : strategy ? { label: strategyLabel(strategy), fetch: strategy.fetch, read: strategy.read, laneState: strategy.laneState } : null,
      claimedAt: claim.claimedAt, expiresAt: claim.expiresAt,
      claimAgeSeconds: Math.max(0, Math.floor((Date.parse(nowIso) - Date.parse(claim.claimedAt)) / 1000)),
      heartbeatAt: run?.updated_at ?? null, runId: run?.id ?? null,
    };

    if (workerClass === "discovery") {
      if (maintenance || !lane) {
        overlaySlot(claim.workerClass, claim.slot, "running", claim.workerId, claim.claimId);
        discovery.push({ ...base, status: "running", step: { phase: "maintenance", seq: null, rungSize: null, rung: null, rungs: null }, attemptState: "maintenance", progress: null, currentPostingId: null, method: null, methodAt: null, cycle: { attempted: 0, conclusive: 0 }, pendingPostings: 0 });
        continue;
      }
      const steps = run ? await listSteps(db, run.id) : [];
      const open = steps.find((st) => st.status === "planned") ?? null;
      const ladder: number[] = run ? JSON.parse(run.ladder) as number[] : [];
      const ids = open?.postingIds ?? [];
      const currentPostingId = ids[0] ?? null;
      const m = await methodOf(db, currentPostingId);
      let attempted = 0, conclusive = 0;
      for (const st of steps) if (st.phase === "ladder" && st.status === "done") for (const result of st.results ?? []) { attempted++; if (!result.retryWait && result.verdict !== "pending" && result.verdict !== "throttled") conclusive++; }
      const status: WorkerBase["status"] = run === null && m.method === null ? "starting" : "running";
      overlaySlot(claim.workerClass, claim.slot, status, claim.workerId, claim.claimId);
      discovery.push({
        ...base, status,
        step: { phase: run?.phase ?? null, seq: open?.seq ?? null, rungSize: open?.rungSize ?? null, rung: run?.phase === "ladder" && ladder.length ? run.rung_index + 1 : null, rungs: run?.phase === "ladder" && ladder.length ? ladder.length : null },
        attemptState: strategy?.laneState ?? "pending",
        progress: run?.phase === "ladder" && ladder.length ? { done: run.rung_index, total: ladder.length, percent: Math.round((run.rung_index / ladder.length) * 100), basis: "completed ladder rungs / ladder length" } : null,
        currentPostingId, method: m.method, methodAt: m.at, cycle: { attempted, conclusive }, pendingPostings: postingCounts.get(lane) ?? 0,
      });
      continue;
    }

    const m = await methodOf(db, postingId);
    const status: WorkerBase["status"] = m.method === null ? "starting" : "running";
    overlaySlot(claim.workerClass, claim.slot, status, claim.workerId, claim.claimId);
    const item: RetrievalWorker = { ...base, status, currentPostingId: postingId, method: m.method, methodAt: m.at, lease: m.lease, progress: null };
    if (workerClass === "execution") execution.push(item);
    else if (workerClass === "heavy") heavy.push(item);
    else retry.push(item);
  }
  const slots = projectWorkerSlots(capacity.maxima, capacity.dispatches, slotOverlays);
  return { asOf: nowIso, classes: capacity.classes, maxima: capacity.maxima, slots, execution, discovery, heavy, retry };
}
