// src/runtime-control/controller.ts — the global Stop SCOPE / Start SCOPE orchestration over the per-module contract (Taiga SCOPE Story #749 /
// Task #762, ADR-0075 RC-6..RC-11). It knows no module. It only writes `desired` through the atomic store primitives (stopAll / startAll /
// invalidateSnapshot) and OBSERVES convergence from what the modules themselves report: there is no kill, no signal, no force path and no
// reach into a module's internals. API / Web / MCP are not modules, so nothing here can address them.
//  - Stop = stopAll (snapshot + flips in one transaction, idempotent) followed by observeStop (waits for the modules to report `stopped`).
//  - observeStop never declares a module stopped: it reads the module's own report (RC-9), optionally cross-checked by an injected probe (RC-10).
//    The observation deadline is NOT a failure (Task #773): a module that is still legitimately draining keeps the operation in `stopping` with a
//    non-terminal `drain_deadline` attention reason naming the module/resource/holder (RC-11), and the host keeps observing until the resources release
//    (also after an API restart: reconcile resumes it). `failed` is reserved for a module that reports an actual error.
//  - Start = startAll, ONE transaction (RC-7/8): a crash leaves the snapshot either untouched (Start is simply re-run) or fully consumed.
//  - reconcile() is the boot-time step (RC-8): it re-derives what to do from the persisted operation row plus module state.
import type { DbDriver } from "../db/driver.ts";
import type { ErrorReason, SnapshotOutcome } from "./types.ts";
import { RuntimeControlError } from "./types.ts";
import { readLastConsumedOperation, readOpenOperation, readOpenOperationById, readRegistrations } from "./store.ts";
import { getModule, invalidateSnapshot, readModules, setStopPhase, startAll, stopAll, type ModuleView, type StartResult, type StopResult } from "./store.ts";

export interface Holder { pid: number; command: string }
export interface CrossCheck { quiet: boolean; holders?: Holder[]; /** what is still held when it is not a process (e.g. lane claims), shown as the attention detail */ detail?: string }

export interface ObserveOptions {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Optional independent probe (RC-10), e.g. DB holders / job processes. Required quiet streak applies to it too. */
  crossCheck?: () => Promise<CrossCheck>;
  /** The observation deadline: when it passes with work still draining the operation is flagged `drain_deadline` (attention), never `failed`. */
  drainTimeoutMs?: number;
  /** Host mode: after the deadline keep observing (every `slowPollMs`) until the modules quiesce or one reports an error, instead of returning. */
  keepObserving?: boolean;
  /** Called once when the deadline flags a slow drain (attention), so the host can log it; never affects the outcome. */
  onAttention?: (error: ErrorReason) => void;
  slowPollMs?: number;
  pollMs?: number;
  /** consecutive quiet polls required (default 2, as the maintenance drain) */
  quietPolls?: number;
}

export interface StopObservation {
  operationId: number;
  /** `stopping` with `error` set = the observation deadline passed while work is still draining (attention, not a failure) */
  phase: "stopped" | "failed" | "stopping";
  /** modules still draining/running when observation ended (empty when stopped) */
  pending: { moduleKey: string; operational: string | null; inFlight: number }[];
  /** registered modules that have never reported: no evidence either way, never counted as stopped */
  unobserved: string[];
  /** modules registered after the snapshot and found ON: reported, never flipped or added to the restore set */
  addedWhileStopping: string[];
  /** modules the operator re-enabled after the snapshot: operator precedence, excluded from convergence */
  operatorOverrides: string[];
  error: ErrorReason | null;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function classify(views: ModuleView[], snapshotCreatedAt: string, registeredAt: Map<string, string>) {
  const pending: StopObservation["pending"] = [];
  const unobserved: string[] = [];
  const addedWhileStopping: string[] = [];
  const operatorOverrides: string[] = [];
  let erroring: ModuleView | null = null;
  for (const m of views) {
    if ((registeredAt.get(m.moduleKey) ?? "") > snapshotCreatedAt) { if (m.desired === "on") addedWhileStopping.push(m.moduleKey); continue; }
    if (m.desired === "on") { operatorOverrides.push(m.moduleKey); continue; }
    if (m.operational === null) { unobserved.push(m.moduleKey); continue; }
    if (m.operational === "stopped" && m.inFlight === 0) continue;
    if (m.operational === "error" && !m.fenceSuppressed) erroring ??= m;
    pending.push({ moduleKey: m.moduleKey, operational: m.operational, inFlight: m.inFlight });
  }
  return { pending, unobserved, addedWhileStopping, operatorOverrides, erroring };
}

/** Waits (read-only apart from the operation phase) until every stopped module reports `stopped`, or fails explicitly on timeout. */
export async function observeStop(db: DbDriver, operationId: number, opts: ObserveOptions = {}): Promise<StopObservation> {
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? realSleep;
  const pollMs = opts.pollMs ?? 1_000;
  const required = opts.quietPolls ?? 2;
  const deadline = now().getTime() + (opts.drainTimeoutMs ?? 120_000);
  const op = await readOpenOperationById(db, operationId);
  if (!op) throw new Error(`operation ${operationId} is not open`);
  if (op.phase === "failed") await setStopPhase(db, operationId, "stopping", null, now()); // a failed observation is retried, never silently dropped
  let quiet = 0;
  let flagged = op.phase === "stopping" && op.error_code === "drain_deadline";
  for (;;) {
    const views = await readModules(db, now());
    const regs = await readRegistrations(db);
    const c = classify(views, op.created_at, regs);
    const probe = c.pending.length === 0 && opts.crossCheck ? await opts.crossCheck() : null;
    const settled = c.pending.length === 0 && (probe ? probe.quiet : true);
    quiet = settled ? quiet + 1 : 0;
    const base = { operationId, pending: c.pending, unobserved: c.unobserved, addedWhileStopping: c.addedWhileStopping, operatorOverrides: c.operatorOverrides };
    if (quiet >= required) {
      await setStopPhase(db, operationId, "stopped", null, now());
      return { ...base, phase: "stopped", error: null };
    }
    if (!settled && now().getTime() >= deadline) {
      const first = c.erroring ?? (c.pending[0] ? views.find((v) => v.moduleKey === c.pending[0].moduleKey)! : null);
      const heldSince = first?.resources[0]?.heldSince;
      const ageS = heldSince ? Math.max(0, Math.round((now().getTime() - Date.parse(heldSince)) / 1000)) : null;
      const error: ErrorReason = first
        ? { code: c.erroring ? (c.erroring.error?.code ?? "module_error") : "drain_deadline", module: first.moduleKey, resource: first.resources[0] ? `${first.resources[0].kind}:${first.resources[0].id}` : undefined, detail: c.erroring?.error?.detail ?? `still ${first.operational} with ${first.inFlight} in flight${ageS === null ? "" : `; oldest resource held ${ageS}s`}` }
        : { code: "drain_deadline", holder: probe?.holders?.[0], detail: probe?.detail ?? "independent probe has not gone quiet yet" };
      if (!first && probe?.holders?.[0]) error.holder = probe.holders[0];
      if (c.erroring) { // a module that reports an actual error is a real failure, never a slow drain
        await setStopPhase(db, operationId, "failed", error, now());
        return { ...base, phase: "failed", error };
      }
      if (!flagged) { await setStopPhase(db, operationId, "stopping", error, now()); flagged = true; try { opts.onAttention?.(error); } catch { /* logging only */ } }
      if (!opts.keepObserving) return { ...base, phase: "stopping", error };
      await sleep(opts.slowPollMs ?? 5_000);
      continue;
    }
    await sleep(pollMs);
  }
}

/** True for transient PostgreSQL transaction/lock contention, the only database failure Stop/Start retries. */
export function isBusyError(e: unknown): boolean {
  const err = e as { code?: string; message?: string } | null;
  return Boolean(err) && (
    err!.code === "40001" ||
    err!.code === "40P01" ||
    err!.code === "55P03" ||
    /could not serialize|deadlock detected|lock timeout/i.test(String(err!.message ?? ""))
  );
}

export interface RetryOptions { attempts?: number; baseDelayMs?: number; maxDelayMs?: number; sleep?: (ms: number) => Promise<void> }

/**
 * Task #773: Stop and Start are single atomic transactions, so an attempt that hit lock contention (the workers write at the same time) rolled back
 * completely and re-running it is safe and idempotent (stopAll returns the already-open operation). Bounded retry with backoff; when it is exhausted
 * the failure is explicit (`database_busy`), never a silent half-applied request.
 */
export async function retryOnBusy<T>(run: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 6;
  const sleep = opts.sleep ?? realSleep;
  for (let i = 1; ; i++) {
    try { return await run(); } catch (e) {
      if (!isBusyError(e)) throw e;
      if (i >= attempts) throw new RuntimeControlError("database_busy", `the database stayed busy after ${attempts} attempts; nothing was applied, retry the request`);
      await sleep(Math.min(opts.maxDelayMs ?? 2_000, (opts.baseDelayMs ?? 250) * 2 ** (i - 1)));
    }
  }
}

/** The Stop REQUEST (snapshot-and-flip) with the bounded busy retry. The observation is separate and never part of the request. */
export const requestStop = (db: DbDriver, opts: RetryOptions & { now?: Date } = {}): Promise<StopResult> => retryOnBusy(() => stopAll(db, opts.now), opts);

/** Global Stop: the atomic snapshot-and-flip, then observation. Idempotent: a repeated Stop returns the original operation and restore set. */
export async function stopScope(db: DbDriver, opts: ObserveOptions = {}): Promise<{ stop: StopResult; observation: StopObservation }> {
  const stop = await requestStop(db, { now: opts.now?.(), ...(opts.sleep ? { sleep: opts.sleep } : {}) });
  return { stop, observation: await observeStop(db, stop.operationId, opts) };
}

/** Global Start: one transaction. `no_snapshot` is a typed no-op. */
export function startScope(db: DbDriver, now?: Date, opts: RetryOptions = {}): Promise<StartResult> {
  return retryOnBusy(() => startAll(db, now), opts); // one transaction: a busy attempt rolled back whole, so the retry is safe (Task #773)
}

export type ReconcileAction =
  | { action: "none" }
  | { action: "resume_stop"; operationId: number }
  | { action: "left_open"; operationId: number; phase: string }
  | { action: "invalidated"; operationId: number; reason: string };

/**
 * Boot-time reconcile (RC-8). Idempotent; never rewrites the snapshot or an operator's desired state.
 *  - an open snapshot older than a completed database restore no longer describes the world => closed as snapshot_invalidated (audited);
 *  - an operation caught in `stopping` (or `failed` by the legacy drain_timeout) => the caller resumes observeStop;
 *  - `stopped`/`failed` stay open for the operator's Start.
 * (A crash during Start needs no repair step: Start is one transaction, so the snapshot is either still open or already consumed.)
 */
export async function reconcile(db: DbDriver, opts: { restoreFinishedAt?: string | null; now?: Date } = {}): Promise<ReconcileAction> {
  const open = await readOpenOperation(db);
  if (!open) return { action: "none" };
  if (opts.restoreFinishedAt && open.created_at < opts.restoreFinishedAt) {
    const reason = `database restored at ${opts.restoreFinishedAt}, after the Stop snapshot of ${open.created_at}`;
    await invalidateSnapshot(db, reason, opts.now);
    return { action: "invalidated", operationId: open.id, reason };
  }
  // `failed` by a drain timeout is the pre-#773 vocabulary of a slow drain: it converges on its own, no operator replay.
  if (open.phase === "stopping" || (open.phase === "failed" && open.error_code === "drain_timeout")) return { action: "resume_stop", operationId: open.id };
  return { action: "left_open", operationId: open.id, phase: open.phase };
}

export interface StartProgressModule {
  moduleKey: string;
  outcome: SnapshotOutcome;
  desired: string;
  operational: string | null;
  /** restored modules are `pending` until they report idle/running; `error` is explicit */
  state: "settled" | "pending" | "error";
}
export interface StartProgress {
  operationId: number | null; partial: boolean; unregistered: string[]; modules: StartProgressModule[];
  /** when the Stop this Start answered was issued, and when the Start was applied (null when there is no Start to describe) */
  stoppedAt: string | null; startedAt: string | null;
}

/** Per-module visibility of the last Start: what was restored and whether each restored module is actually back (partial Start stays visible). */
export async function readStartProgress(db: DbDriver, now?: Date): Promise<StartProgress> {
  const last = await readLastConsumedOperation(db);
  if (!last || last.error_code === "snapshot_invalidated") return { operationId: last?.id ?? null, partial: false, unregistered: [], modules: [], stoppedAt: null, startedAt: null };
  const outcomes = JSON.parse(last.outcomes ?? "{}") as Record<string, SnapshotOutcome>;
  const modules: StartProgressModule[] = [];
  for (const [moduleKey, outcome] of Object.entries(outcomes).sort(([a], [b]) => a.localeCompare(b))) {
    const m = await getModule(db, moduleKey, now);
    const op = m?.operational ?? null;
    const state = op === "error" ? "error" : outcome === "restored" && op !== "idle" && op !== "running" ? "pending" : "settled";
    modules.push({ moduleKey, outcome, desired: m?.desired ?? "off", operational: op, state });
  }
  const unregistered = last.error_detail ? ((JSON.parse(last.error_detail) as { unregistered?: string[] }).unregistered ?? []) : [];
  return { operationId: last.id, partial: modules.some((x) => x.state !== "settled") || unregistered.length > 0, unregistered, modules, stoppedAt: last.created_at, startedAt: last.consumed_at };
}
