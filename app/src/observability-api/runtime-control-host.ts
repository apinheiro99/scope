// src/observability-api/runtime-control-host.ts — hosts the validated Stop/Start controller (#762) inside the always-available API process
// (Taiga SCOPE Story #749 / Task #766, ADR-0075 RC-8, RC-14). Two jobs:
//  - observeInBackground: the ONE observer of a Stop in this process. Stop itself is atomic and returns at once; the drain is only OBSERVED from what
//    the modules report. Used by POST /runtime-control/stop and by the boot step below.
//  - hostRuntimeControlAtBoot / reconcileRuntimeControl: the boot-time reconcile. An open snapshot older than a completed database restore is
//    invalidated (audited, `desired` untouched); an operation caught in `stopping` (the API died mid-Stop) resumes its observation WITHOUT the
//    operator pressing Stop again; `stopped` / `failed` stay open for the operator's Start. Idempotent. There is no kill, signal or force path.
import type { DbDriver } from "../db/driver.ts";
import { readOperationState } from "../maintenance/state.ts";
import { listLiveClaims } from "../onboarding-claims.ts";
import { observeStop, reconcile, type CrossCheck, type ObserveOptions, type ReconcileAction } from "../runtime-control/index.ts";
import type { HolderInput } from "../runtime-control/monitor.ts";
import { logApiEvent } from "./logging.ts";

let observing: Promise<unknown> | null = null;
export const isObserving = (): boolean => observing !== null;

type DbSource = DbDriver | (() => DbDriver);
const resolveDb = (source: DbSource): DbDriver => (typeof source === "function" ? source() : source);
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** The API releases its connection when idle or fenced (db.ts); an observation outlives that and simply reopens through the source. */
const isReleasedHandle = (e: unknown): boolean => e instanceof Error && (e.name === "DbFencedError" || /not open|closed|after calling end on the pool/i.test(e.message));

/** Independent quiescence probe (RC-10): nothing outside the runtime-control modules may still hold the database. */
export function externalHoldersProbe(source: DbSource): () => Promise<CrossCheck> {
  return async () => {
    const db = resolveDb(source);
    const holders: HolderInput[] = [];
    // Task #773: a module that reports stopped is not enough while a pool lane claim is still live (nobody owns it any more, or its owner never released it).
    const nowIso = new Date().toISOString();
    const claims = await listLiveClaims(db, nowIso);
    const claimText = claims.map((c) => `${c.provider} (worker ${c.workerId}, held ${Math.max(0, Math.round((Date.parse(nowIso) - Date.parse(c.claimedAt)) / 1000))}s)`).join(", ");
    return {
      quiet: holders.length === 0 && claims.length === 0,
      holders: holders.map((h) => ({ pid: h.pid, command: h.command })),
      ...(claims.length > 0 ? { detail: `${claims.length} onboarding lane claim(s) still live: ${claimText}` } : {}),
    };
  };
}

/**
 * Starts observing a Stop unless one is already observed in this process (Task #773: the ONE observer, used by POST /runtime-control/stop and the boot
 * reconcile). Observation has no end but a terminal phase: past the observation deadline it flags attention and keeps going, and when the API's own
 * connection is released meanwhile it reopens and resumes from the persisted operation. Never throws; a failure is logged and the operation stays open.
 */
export function observeInBackground(source: DbSource, operationId: number, opts: ObserveOptions = {}): boolean {
  if (observing !== null) return false;
  observing = (async () => {
    for (;;) {
      try {
        const o = await observeStop(resolveDb(source), operationId, {
          crossCheck: externalHoldersProbe(source), keepObserving: true,
          onAttention: (e) => logApiEvent("runtime_control.drain_deadline", "WARN", `Stop operation ${operationId} is still draining past the observation deadline (${e.module ?? "?"}: ${e.detail ?? ""}); observation continues`, { status: "info" }),
          ...opts,
        });
        logApiEvent("runtime_control.stop_observed", "INFO", `Stop operation ${operationId} observation ended in phase ${o.phase}`, { status: "info" });
        return;
      } catch (e) {
        if (!isReleasedHandle(e)) { logApiEvent("runtime_control.observe_failed", "ERROR", `stop observation failed: ${e instanceof Error ? e.message : String(e)}`, { status: "failed" }); return; }
        await (opts.sleep ?? realSleep)(opts.slowPollMs ?? 5_000);
      }
    }
  })().finally(() => { observing = null; });
  return true;
}

/** When the last completed database restore finished (the maintenance state lives outside PostgreSQL), or null. */
export function lastRestoreFinishedAt(): string | null {
  try {
    const s = readOperationState();
    return s && s.kind === "restore" && s.phase === "completed" ? s.finishedAt : null;
  } catch { return null; }
}

/** One reconcile step: invalidate a snapshot older than a completed restore; resume the observation of a Stop caught mid-way. */
export async function reconcileRuntimeControl(source: DbSource, opts: { restoreFinishedAt?: string | null; observe?: ObserveOptions; now?: Date } = {}): Promise<ReconcileAction> {
  const action = await reconcile(resolveDb(source), { restoreFinishedAt: opts.restoreFinishedAt === undefined ? lastRestoreFinishedAt() : opts.restoreFinishedAt, now: opts.now });
  if (action.action === "resume_stop") {
    const started = observeInBackground(source, action.operationId, opts.observe);
    logApiEvent("runtime_control.resume_stop", "INFO", `resuming the observation of Stop operation ${action.operationId}${started ? "" : " (already observed)"}`, { status: "info" });
  } else if (action.action === "invalidated") {
    logApiEvent("runtime_control.snapshot_invalidated", "WARN", action.reason, { status: "info" });
  }
  return action;
}

/** API boot: never prevents the API from starting. A database fenced by another process at boot is retried (the Stop would otherwise never converge). */
export async function hostRuntimeControlAtBoot(getDriver: () => DbDriver, opts: { retries?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<ReconcileAction | null> {
  const retries = opts.retries ?? 12;
  for (let attempt = 0; ; attempt++) {
    try {
      return await reconcileRuntimeControl(getDriver);
    } catch (e) {
      logApiEvent("runtime_control.reconcile_failed", attempt < retries && isReleasedHandle(e) ? "WARN" : "ERROR", `boot reconcile failed: ${e instanceof Error ? e.message : String(e)}`, { status: "failed" });
      if (attempt >= retries || !isReleasedHandle(e)) return null;
      await (opts.sleep ?? realSleep)(opts.delayMs ?? 5_000);
    }
  }
}
