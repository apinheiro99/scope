// persistence-role: read-model — declared read contract over canonical tables; no writes outside its own derived rows, no I/O
// src/runtime-control/monitor.ts — the canonical monitoring read model of runtime control (Taiga SCOPE Story #749 / Task #764, ADR-0075).
// One read of the SHARED runtime-control state: desired / admission / operational / in-flight / owned resources / duration per module, the open
// Stop operation and its snapshot metadata, the last Start's per-module progress, the maintenance fence and quiesce leases, and the processes that
// hold the database without being a runtime-control module. It re-derives nothing per module: every module field is the store's own ModuleView, and
// the only additions are explicit `attention` findings (stale heartbeat, module error, hung drain, never reported). It is read-only and does not
// depend on any module being running, so it stays answerable while every work module is stopped. The control plane (API / Web / MCP) is passed in
// by the caller and reported under its own key: it is not a work module. No tokens, credentials or session material are read or returned; a holder's
// command line is reduced to executable + script name.
import type { DbDriver } from "../db/driver.ts";
import { readStartProgress, type StartProgress } from "./controller.ts";
import { readModules, type ModuleView } from "./store.ts";
import type { ErrorReason, Operational } from "./types.ts";

/** A draining/running module that wants to be stopped for longer than this is reported as hung (the controller's default drain timeout). */
export const HUNG_AFTER_MS_DEFAULT = 120_000;

export type AttentionCode = "heartbeat_stale" | "module_error" | "hung" | "never_reported";
export interface Attention { code: AttentionCode; detail: string }
export interface MonitoredModule extends ModuleView { attention: Attention[] }

export interface FenceInput {
  active: boolean;
  stale: boolean;
  lock: { operationId: string; kind: string; origin: string; pid: number; startedAt: string } | null;
}
export interface HolderInput { pid: number; command: string; module: string | null; resources: string[] }
export interface ExternalHolder { pid: number; command: string; resources: string[] }

export interface MonitorOptions {
  now?: Date;
  fence?: FenceInput | null;
  /** Processes holding the database open (already classified by the caller). Those that are a module's reported pid are not external. */
  holders?: HolderInput[] | null;
  /** The control plane status of the API / Web / MCP, reported separately from the stoppable work modules (#763). */
  controlPlane?: unknown;
  hungAfterMs?: number;
}

/** `stop_attention` = the observation deadline passed while work is still draining (not a failure; it converges on its own). */
export type ScopeState = "running" | "stopping" | "stop_attention" | "stopped" | "stop_failed";

export interface OperationView {
  id: number;
  phase: "stopping" | "stopped" | "failed";
  createdAt: string;
  updatedAt: string;
  durationMs: number;
  /** modules that were ON when Stop was issued: what Start will restore (unless the operator changed them since) */
  snapshot: { modules: string[]; count: number };
  error: ErrorReason | null;
}

export interface RuntimeControlModel {
  generatedAt: string;
  scope: { state: ScopeState; since: string | null; startPartial: boolean };
  summary: { modules: number; byOperational: Record<string, number>; byAdmission: Record<string, number>; inFlight: number; needsAttention: number };
  modules: MonitoredModule[];
  stop: OperationView | null;
  start: StartProgress;
  maintenance: {
    fence: { active: boolean; stale: boolean; kind: string | null; origin: string | null; startedAt: string | null; ownerPid: number | null };
    quiesce: { id: number; kind: string; ownerLabel: string; ownerPid: number | null; createdAt: string; leaseExpiresAt: string }[];
  };
  externalHolders: { probed: boolean; holders: ExternalHolder[] };
  controlPlane: unknown;
}

/** Executable basename + script basename only: command lines may carry arguments that are not for display. */
export function safeCommand(command: string): string {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  const base = (p: string) => p.split("/").pop() ?? p;
  const script = parts.slice(1).find((p) => !p.startsWith("-"));
  return [parts[0] ? base(parts[0]) : "", script ? base(script) : ""].filter(Boolean).join(" ");
}

function attentionFor(m: ModuleView, hungAfterMs: number): Attention[] {
  const out: Attention[] = [];
  if (m.error?.code === "heartbeat_stale") out.push({ code: "heartbeat_stale", detail: m.error.detail ?? "heartbeat is stale" });
  else if (m.operational === "error") out.push({ code: "module_error", detail: m.error?.detail ?? m.error?.code ?? "module reports an error" });
  if (m.desired === "off" && (m.operational === "draining" || m.operational === "running") && m.stateDurationMs !== null && m.stateDurationMs > hungAfterMs) {
    out.push({ code: "hung", detail: `still ${m.operational} with ${m.inFlight} in flight, ${Math.round(m.stateDurationMs / 1000)}s after being turned off` });
  }
  if (m.operational === null) out.push({ code: "never_reported", detail: "registered but has never reported its state (no evidence either way)" });
  return out;
}

function parseError(detail: string | null, code: string | null): ErrorReason | null {
  if (detail) { try { return JSON.parse(detail) as ErrorReason; } catch { /* plain text detail */ } }
  return code ? { code, detail: detail ?? undefined } : null;
}

const tally = <T>(items: T[], key: (t: T) => string): Record<string, number> => {
  const r: Record<string, number> = {};
  for (const i of items) r[key(i)] = (r[key(i)] ?? 0) + 1;
  return r;
};

export async function readRuntimeControlModel(db: DbDriver, opts: MonitorOptions = {}): Promise<RuntimeControlModel> {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const fence = opts.fence ?? null;
  const views = await readModules(db, now, { fenced: Boolean(fence?.active) });
  const modules: MonitoredModule[] = views.map((m) => ({ ...m, attention: attentionFor(m, opts.hungAfterMs ?? HUNG_AFTER_MS_DEFAULT) }));

  const op = (await db.query<{ id: number; phase: OperationView["phase"]; snapshot: string; created_at: string; updated_at: string; error_code: string | null; error_detail: string | null }>(
    "SELECT id, phase, snapshot, created_at, updated_at, error_code, error_detail FROM runtime_control_operations WHERE consumed_at IS NULL"))[0];
  const stop: OperationView | null = op
    ? {
        id: op.id, phase: op.phase, createdAt: op.created_at, updatedAt: op.updated_at, durationMs: nowMs - Date.parse(op.created_at),
        snapshot: (() => { const keys = JSON.parse(op.snapshot) as string[]; return { modules: keys, count: keys.length }; })(),
        error: parseError(op.error_detail, op.error_code),
      }
    : null;
  const start = await readStartProgress(db, now);

  const quiesce = (await db.query<{ id: number; kind: string; owner_label: string; owner_pid: number | null; created_at: string; lease_expires_at: string }>(
    "SELECT id, kind, owner_label, owner_pid, created_at, lease_expires_at FROM runtime_quiesce_requests WHERE released_at IS NULL AND lease_expires_at > ? ORDER BY id", [now.toISOString()]))
    .map((q) => ({ id: q.id, kind: q.kind, ownerLabel: q.owner_label, ownerPid: q.owner_pid, createdAt: q.created_at, leaseExpiresAt: q.lease_expires_at }));

  const modulePids = new Set(views.map((m) => m.pid).filter((p): p is number => p !== null));
  const holders = (opts.holders ?? []).filter((h) => h.module === null && !modulePids.has(h.pid))
    .map((h) => ({ pid: h.pid, command: safeCommand(h.command), resources: h.resources }));

  const state: ScopeState = !stop ? "running" : stop.phase === "failed" ? "stop_failed" : stop.phase === "stopping" && stop.error?.code === "drain_deadline" ? "stop_attention" : stop.phase;
  return {
    generatedAt: now.toISOString(),
    scope: { state, since: stop?.createdAt ?? null, startPartial: start.partial },
    summary: {
      modules: modules.length,
      byOperational: tally(modules, (m) => (m.operational ?? "unreported") satisfies Operational | "unreported"),
      byAdmission: tally(modules, (m) => m.admission),
      inFlight: modules.reduce((n, m) => n + m.inFlight, 0),
      needsAttention: modules.filter((m) => m.attention.length > 0).length,
    },
    modules, stop, start,
    maintenance: {
      fence: { active: Boolean(fence?.active), stale: Boolean(fence?.stale), kind: fence?.lock?.kind ?? null, origin: fence?.lock?.origin ?? null, startedAt: fence?.lock?.startedAt ?? null, ownerPid: fence?.lock?.pid ?? null },
      quiesce,
    },
    externalHolders: { probed: opts.holders != null, holders },
    controlPlane: opts.controlPlane ?? null,
  };
}
