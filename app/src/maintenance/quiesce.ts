// src/maintenance/quiesce.ts — maintenance/backup as a CLIENT of the shared runtime-control mechanism (Taiga SCOPE Story #749 / Task #754,
// ADR-0075 RC-4/RC-10/RC-11/RC-13). It adds no drain state machine: drainWorkers in backup.ts stays the one drain loop and keeps its measured
// quiescence (running occurrences + job processes + DB holders, two quiet probes in a row). This file only
//  - registers the temporary admission-lock intent (a lease row; never touches module `desired` or the Stop snapshot),
//  - explains what is left in terms of the shared vocabulary (module reports, holder PID/command),
//  - shapes the explicit timeout error (module / resource / holder). Nothing here signals or kills a process.
// The file-based fence stays the authoritative lock while the DB may be replaced; the DB row is a best-effort mirror and is never required.
import fs from "node:fs";
import type { DbDriver } from "../db/driver.ts";
import { pruneReleasedQuiesceRequests } from "../runtime-control/store.ts";
import { acquireQuiesce, readModules, releaseQuiesce, renewQuiesce, type ErrorReason } from "../runtime-control/index.ts";

export const QUIESCE_LEASE_MS = 5 * 60_000;

export interface MaintenanceQuiesce {
  /** null when the runtime-control tables are not there (older database): the fence file alone still protects the operation. */
  readonly id: number | null;
  renew(): Promise<void>;
  release(): Promise<void>;
}

export async function beginMaintenanceQuiesce(db: DbDriver, ownerLabel: string, leaseMs: number = QUIESCE_LEASE_MS): Promise<MaintenanceQuiesce> {
  let id: number | null = null;
  try {
    // history of released requests is evidence for a week, then trimmed
    await pruneReleasedQuiesceRequests(db, new Date(Date.now() - 7 * 86_400_000));
    id = await acquireQuiesce(db, { kind: "maintenance", ownerPid: process.pid, ownerLabel, leaseMs });
  } catch { id = null; }
  return {
    id,
    async renew() { if (id !== null) { try { await renewQuiesce(db, id, leaseMs); } catch { /* mirror only */ } } },
    async release() { if (id !== null) { try { await releaseQuiesce(db, id); } catch { /* mirror only */ } } },
  };
}

export interface HolderInfo { pid: number; command: string; /** the runtime-control module whose reported pid this is, else null (an external holder) */ module: string | null; resources: string[] }
export interface ModuleBrief { module: string; reported: string | null; inFlight: number; resources: string[]; pid: number | null }

/** Module reports for the drain explanation. Fence-aware: a module that stopped writing because of the fence is not an error. Best effort. */
export async function moduleBriefs(db: DbDriver): Promise<ModuleBrief[]> {
  try {
    return (await readModules(db, undefined, { fenced: true }))
      .filter((m) => m.reportedOperational !== null)
      .map((m) => ({ module: m.moduleKey, reported: m.reportedOperational, inFlight: m.inFlight, resources: m.resources.map((r) => r.kind), pid: m.pid }));
  } catch { return []; }
}

export function commandOf(pid: number, procRoot: string = "/proc"): string {
  try { return fs.readFileSync(`${procRoot}/${pid}/cmdline`, "utf8").split("\0").join(" ").trim().slice(0, 160); } catch { return ""; }
}

export function describeHolders(pids: number[], briefs: ModuleBrief[], procRoot: string = "/proc"): HolderInfo[] {
  return pids.map((pid) => {
    const m = briefs.find((b) => b.pid === pid);
    return { pid, command: commandOf(pid, procRoot), module: m?.module ?? null, resources: m?.resources ?? [] };
  });
}

/** Explicit reasons for a drain that did not converge: exact module / resource / holder, never a bare "timed out". */
export function drainReasons(left: { occurrences: { job: string; runId: string | null }[]; processes: { pid: number; job: string }[]; holders: HolderInfo[] }): ErrorReason[] {
  return [
    ...left.occurrences.map((o): ErrorReason => ({ code: "drain_timeout", module: o.job, resource: "occurrence", detail: o.runId ? `run ${o.runId}` : undefined })),
    ...left.processes.map((p): ErrorReason => ({ code: "drain_timeout", module: p.job, resource: "job_process", holder: { pid: p.pid, command: commandOf(p.pid) } })),
    ...left.holders.map((h): ErrorReason => ({ code: "drain_timeout", module: h.module ?? undefined, resource: h.module ? (h.resources[0] ?? "db_handle") : "db_handle", holder: { pid: h.pid, command: h.command }, detail: h.module ? undefined : "external holder (not a runtime-control module)" })),
  ];
}

export class DrainTimeoutError extends Error {
  readonly reasons: ErrorReason[];
  constructor(message: string, reasons: ErrorReason[]) {
    super(message);
    this.name = "DrainTimeoutError";
    this.reasons = reasons;
  }
}
