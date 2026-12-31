// persistence-role: store — owner of its tables; every statement goes through DbDriver / the caller connection
// src/runtime-control/store.ts — canonical writer/reader for the runtime-control tables (migration v56, ADR-0075).
// SQL only through DbDriver, standard SQL only (PostgreSQL-first, PostgreSQL-ready). Every function takes an optional `now`
// so tests and callers can drive the clock; timestamps are ISO-8601 UTC strings (lexicographic order == time order).
import type { DbDriver } from "../db/driver.ts";
const SET_DESIRED_SQL = "UPDATE runtime_modules SET desired = ?, desired_source = ?, desired_changed_at = ? WHERE module_key = ? RETURNING module_key";
import {
  DEFAULT_REPORT_INTERVAL_MS, RuntimeControlError, SHAPES, STALE_HEARTBEAT_INTERVALS, isOperational,
  type Admission, type AdmissionReason, type Desired, type DesiredSource, type ErrorReason, type Operational, type OwnedResource,
  type Shape, type SnapshotOutcome, type StopPhase, type WorkItem,
} from "./types.ts";

const iso = (now?: Date) => (now ?? new Date()).toISOString();

export interface RegisterModuleInput {
  moduleKey: string;
  shape: Shape;
  hostModuleKey?: string | null;
  initialDesired: Desired;
  reportIntervalMs?: number;
}

/** Idempotent: inserts the module if absent, never rewrites an existing module's desired state or provenance. */
export async function registerModule(db: DbDriver, input: RegisterModuleInput, now?: Date): Promise<void> {
  if (!(SHAPES as readonly string[]).includes(input.shape)) throw new RuntimeControlError("invalid_input", `unknown shape ${input.shape}`);
  const t = iso(now);
  await db.transaction(async (tx) => {
    if (input.hostModuleKey) {
      const host = await tx.query("SELECT 1 AS x FROM runtime_modules WHERE module_key = ?", [input.hostModuleKey]);
      if (host.length === 0) throw new RuntimeControlError("unknown_host", `host module ${input.hostModuleKey} is not registered`);
    }
    await tx.exec(
      `INSERT INTO runtime_modules (module_key, shape, host_module_key, desired, desired_source, desired_changed_at, report_interval_ms, registered_at)
       VALUES (?, ?, ?, ?, 'migration', ?, ?, ?)
       ON CONFLICT(module_key) DO NOTHING`,
      [input.moduleKey, input.shape, input.hostModuleKey ?? null, input.initialDesired, t, input.reportIntervalMs ?? DEFAULT_REPORT_INTERVAL_MS, t],
    );
  });
}

/** Operator/migration intent. The Stop/Start controller sources are written only by stopAll/startAll. */
export async function setDesired(db: DbDriver, moduleKey: string, desired: Desired, source: "operator" | "migration", now?: Date): Promise<void> {
  if (source !== "operator" && source !== "migration") throw new RuntimeControlError("invalid_source", `setDesired accepts operator|migration, got ${source}`);
  if (desired !== "on" && desired !== "off") throw new RuntimeControlError("invalid_input", `desired must be on|off, got ${desired}`);
  const rows = await db.query<{ module_key: string }>(SET_DESIRED_SQL, [desired, source, iso(now), moduleKey]);
  if (rows.length === 0) throw new RuntimeControlError("unknown_module", `module ${moduleKey} is not registered`);
}

export interface ModuleReport {
  moduleKey: string;
  operational: Operational;
  inFlight: number;
  inFlightItems?: WorkItem[];
  resources?: OwnedResource[];
  pid?: number | null;
  instanceId?: string | null;
  error?: ErrorReason | null;
  observedAt?: Date;
}

function validateReport(r: ModuleReport): void {
  const bad = (m: string) => { throw new RuntimeControlError("invalid_report", m); };
  if (!isOperational(r.operational)) bad(`unknown operational ${String(r.operational)}`);
  if (!Number.isInteger(r.inFlight) || r.inFlight < 0) bad("inFlight must be a non-negative integer");
  const releasable = (r.resources ?? []).filter((x) => x.releasable !== false).length;
  if ((r.operational === "idle" || r.operational === "stopped") && r.inFlight > 0) bad(`${r.operational} cannot have in-flight work`);
  if (r.operational === "running" && r.inFlight === 0) bad("running requires in-flight work");
  if (r.operational === "draining" && r.inFlight === 0 && releasable === 0) bad("draining requires in-flight work or a releasable resource still held");
  if (r.operational === "stopped" && releasable > 0) bad("stopped requires every releasable resource to be released");
  if (r.operational === "error" && !r.error?.code) bad("error requires an error code");
  if (r.operational !== "error" && r.error) bad("an error reason is only valid with operational=error");
}

/** Module-side report (RC-12). A report older than the stored observation is ignored (RC-15). */
export async function reportState(db: DbDriver, r: ModuleReport, now?: Date): Promise<{ applied: boolean; reason?: "stale_observation" }> {
  validateReport(r);
  const observed = iso(r.observedAt ?? now);
  const t = iso(now);
  return db.transaction(async (tx) => {
    const mod = await tx.query("SELECT 1 AS x FROM runtime_modules WHERE module_key = ?", [r.moduleKey]);
    if (mod.length === 0) throw new RuntimeControlError("unknown_module", `module ${r.moduleKey} is not registered`);
    const prev = (await tx.query<{ operational: string; observed_at: string; state_since: string }>(
      "SELECT operational, observed_at, state_since FROM runtime_module_state WHERE module_key = ?", [r.moduleKey]))[0];
    if (prev && observed < prev.observed_at) return { applied: false, reason: "stale_observation" as const };
    const stateSince = prev && prev.operational === r.operational ? prev.state_since : observed;
    await tx.exec(
      `INSERT INTO runtime_module_state
         (module_key, operational, in_flight, in_flight_items, resources, state_since, observed_at, heartbeat_at, pid, instance_id, error_code, error_detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(module_key) DO UPDATE SET operational = excluded.operational, in_flight = excluded.in_flight, in_flight_items = excluded.in_flight_items,
         resources = excluded.resources, state_since = excluded.state_since, observed_at = excluded.observed_at, heartbeat_at = excluded.heartbeat_at,
         pid = excluded.pid, instance_id = excluded.instance_id, error_code = excluded.error_code, error_detail = excluded.error_detail`,
      [r.moduleKey, r.operational, r.inFlight, JSON.stringify(r.inFlightItems ?? []), JSON.stringify(r.resources ?? []), stateSince, observed, t,
        r.pid ?? null, r.instanceId ?? null, r.error?.code ?? null, r.error ? JSON.stringify(r.error) : null],
    );
    return { applied: true };
  });
}

/** Liveness only: bumps heartbeat_at without touching the reported state. No-op if the module never reported. */
export async function heartbeat(db: DbDriver, moduleKey: string, now?: Date): Promise<void> {
  await db.exec("UPDATE runtime_module_state SET heartbeat_at = ? WHERE module_key = ?", [iso(now), moduleKey]);
}

// ── maintenance quiesce (RC-13): same admission mechanism as a client, never changes `desired` ─────────────────────────

export interface QuiesceInput { kind: "maintenance"; ownerPid: number | null; ownerLabel: string; leaseMs: number }

export async function acquireQuiesce(db: DbDriver, input: QuiesceInput, now?: Date): Promise<number> {
  const t = now ?? new Date();
  const rows = await db.query<{ id: number }>(
    "INSERT INTO runtime_quiesce_requests (kind, owner_pid, owner_label, created_at, lease_expires_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
    [input.kind, input.ownerPid, input.ownerLabel, t.toISOString(), new Date(t.getTime() + input.leaseMs).toISOString()],
  );
  return rows[0].id;
}
export async function renewQuiesce(db: DbDriver, id: number, leaseMs: number, now?: Date): Promise<void> {
  const t = now ?? new Date();
  await db.exec("UPDATE runtime_quiesce_requests SET lease_expires_at = ? WHERE id = ? AND released_at IS NULL", [new Date(t.getTime() + leaseMs).toISOString(), id]);
}
export async function releaseQuiesce(db: DbDriver, id: number, now?: Date): Promise<void> {
  await db.exec("UPDATE runtime_quiesce_requests SET released_at = ? WHERE id = ? AND released_at IS NULL", [iso(now), id]);
}

// ── read model ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ModuleView {
  moduleKey: string;
  shape: Shape;
  hostModuleKey: string | null;
  desired: Desired;
  desiredSource: DesiredSource;
  desiredChangedAt: string;
  admission: Admission;
  admissionReasons: AdmissionReason[];
  /** what the module reported; `operational` may differ (heartbeat_stale reads as error) */
  reportedOperational: Operational | null;
  operational: Operational | null;
  inFlight: number;
  inFlightItems: WorkItem[];
  resources: OwnedResource[];
  stateSince: string | null;
  stateDurationMs: number | null;
  heartbeatAgeMs: number | null;
  error: ErrorReason | null;
  pid: number | null;
  changedSinceSnapshot: boolean;
  snapshotOutcome: SnapshotOutcome | null;
  /** true when the report is older than the stale limit only because a maintenance fence suppresses report writes (RC-4): not an error. */
  fenceSuppressed: boolean;
}

interface ModuleRow {
  module_key: string; shape: Shape; host_module_key: string | null; desired: Desired; desired_source: DesiredSource; desired_changed_at: string;
  report_interval_ms: number; operational: Operational | null; in_flight: number | null; in_flight_items: string | null; resources: string | null;
  state_since: string | null; observed_at: string | null; heartbeat_at: string | null; pid: number | null; error_detail: string | null;
}

export async function readModules(db: DbDriver, now?: Date, opts: { fenced?: boolean } = {}): Promise<ModuleView[]> {
  const nowMs = (now ?? new Date()).getTime();
  const nowIso = (now ?? new Date()).toISOString();
  const rows = await db.query<ModuleRow>(
    `SELECT m.module_key, m.shape, m.host_module_key, m.desired, m.desired_source, m.desired_changed_at, m.report_interval_ms,
            s.operational, s.in_flight, s.in_flight_items, s.resources, s.state_since, s.observed_at, s.heartbeat_at, s.pid, s.error_detail
       FROM runtime_modules m LEFT JOIN runtime_module_state s ON s.module_key = m.module_key ORDER BY m.module_key`);
  const maint = await db.query("SELECT 1 AS x FROM runtime_quiesce_requests WHERE released_at IS NULL AND lease_expires_at > ? LIMIT 1", [nowIso]);
  const open = (await db.query<{ id: number; snapshot: string; created_at: string }>(
    "SELECT id, snapshot, created_at FROM runtime_control_operations WHERE consumed_at IS NULL"))[0];
  const last = (await db.query<{ outcomes: string }>(
    "SELECT outcomes FROM runtime_control_operations WHERE consumed_at IS NOT NULL ORDER BY consumed_at DESC, id DESC LIMIT 1"))[0];
  const outcomes: Record<string, SnapshotOutcome> = last?.outcomes ? JSON.parse(last.outcomes) : {};

  const byKey = new Map(rows.map((r) => [r.module_key, r]));
  const own = (r: ModuleRow): AdmissionReason[] => {
    const reasons: AdmissionReason[] = [];
    if (r.desired === "off") reasons.push(r.desired_source === "stop_controller" ? "stop_operation" : "desired_off");
    if (maint.length > 0) reasons.push("maintenance");
    return reasons;
  };

  return rows.map((r) => {
    const reasons = own(r);
    const host = r.host_module_key ? byKey.get(r.host_module_key) : undefined;
    if (host && own(host).length > 0) reasons.push("host_locked");
    let operational = r.operational;
    let error: ErrorReason | null = r.error_detail ? JSON.parse(r.error_detail) : null;
    const hbAge = r.heartbeat_at ? nowMs - Date.parse(r.heartbeat_at) : null;
    let fenceSuppressed = false;
    const heartbeatOld = r.operational && r.operational !== "stopped" && r.operational !== "error" && hbAge !== null && hbAge > r.report_interval_ms * STALE_HEARTBEAT_INTERVALS;
    if (heartbeatOld && opts.fenced) {
      // RC-4: while the maintenance fence is active a correctly fenced module writes nothing, so an old report is expected, not a crash.
      fenceSuppressed = true;
    } else if (heartbeatOld && hbAge !== null) {
      operational = "error";
      error = { code: "heartbeat_stale", module: r.module_key, detail: `last heartbeat ${Math.round(hbAge / 1000)}s ago (limit ${(r.report_interval_ms * STALE_HEARTBEAT_INTERVALS) / 1000}s) while reporting ${r.operational}` };
    }
    const changed = open
      ? r.desired_source === "operator" && r.desired_changed_at > open.created_at
      : false;
    return {
      moduleKey: r.module_key, shape: r.shape, hostModuleKey: r.host_module_key, desired: r.desired, desiredSource: r.desired_source,
      desiredChangedAt: r.desired_changed_at, admission: reasons.length === 0 ? "open" : "locked", admissionReasons: reasons,
      reportedOperational: r.operational, operational, inFlight: r.in_flight ?? 0,
      inFlightItems: r.in_flight_items ? JSON.parse(r.in_flight_items) : [], resources: r.resources ? JSON.parse(r.resources) : [],
      stateSince: r.state_since, stateDurationMs: r.state_since ? nowMs - Date.parse(r.state_since) : null, heartbeatAgeMs: hbAge,
      error, pid: r.pid, changedSinceSnapshot: changed, snapshotOutcome: outcomes[r.module_key] ?? null, fenceSuppressed,
    };
  });
}

/**
 * Persisted in-flight work of ONE module (what its executor reported through begin/end work), [] when the module never reported or its
 * heartbeat is stale (a dead process must not leave phantom occupancy). The one shared reader for pool/read-model occupancy (Task #896).
 */
export async function readInFlightItems(db: DbDriver, moduleKey: string, now?: Date): Promise<WorkItem[]> {
  const r = (await db.query<{ in_flight_items: string | null; operational: string | null; heartbeat_at: string | null; report_interval_ms: number }>(
    `SELECT s.in_flight_items, s.operational, s.heartbeat_at, m.report_interval_ms FROM runtime_modules m
       JOIN runtime_module_state s ON s.module_key = m.module_key WHERE m.module_key = ?`, [moduleKey]))[0];
  if (!r?.in_flight_items || !r.heartbeat_at || r.operational === "stopped" || r.operational === "error") return [];
  if ((now ?? new Date()).getTime() - Date.parse(r.heartbeat_at) > r.report_interval_ms * STALE_HEARTBEAT_INTERVALS) return [];
  return JSON.parse(r.in_flight_items) as WorkItem[];
}

export async function getModule(db: DbDriver, moduleKey: string, now?: Date): Promise<ModuleView | null> {
  return (await readModules(db, now)).find((m) => m.moduleKey === moduleKey) ?? null;
}

// ── Stop / Start primitives (RC-6, RC-7, RC-8). Each is ONE transaction; the controller loop around them is a later Task. ─

export interface StopResult { created: boolean; operationId: number; phase: StopPhase; snapshot: string[] }

/** Atomic and idempotent: snapshot + flips commit together; an already-open operation is returned untouched. */
export async function stopAll(db: DbDriver, now?: Date): Promise<StopResult> {
  const t = iso(now);
  return db.transaction(async (tx) => {
    const open = (await tx.query<{ id: number; phase: StopPhase; snapshot: string }>(
      "SELECT id, phase, snapshot FROM runtime_control_operations WHERE consumed_at IS NULL"))[0];
    if (open) return { created: false, operationId: open.id, phase: open.phase, snapshot: JSON.parse(open.snapshot) as string[] };
    const on = (await tx.query<{ module_key: string }>("SELECT module_key FROM runtime_modules WHERE desired = 'on' ORDER BY module_key")).map((r) => r.module_key);
    const ins = await tx.query<{ id: number }>(
      "INSERT INTO runtime_control_operations (phase, snapshot, open_slot, created_at, updated_at) VALUES ('stopping', ?, 1, ?, ?) RETURNING id",
      [JSON.stringify(on), t, t]);
    for (const key of on) {
      await tx.exec("UPDATE runtime_modules SET desired = 'off', desired_source = 'stop_controller', desired_changed_at = ? WHERE module_key = ?", [t, key]);
    }
    return { created: true, operationId: ins[0].id, phase: "stopping" as const, snapshot: on };
  });
}

export async function setStopPhase(db: DbDriver, operationId: number, phase: "stopping" | "stopped" | "failed", error: ErrorReason | null, now?: Date): Promise<void> {
  const rows = await db.query<{ id: number }>(
    "UPDATE runtime_control_operations SET phase = ?, error_code = ?, error_detail = ?, updated_at = ? WHERE id = ? AND consumed_at IS NULL RETURNING id",
    [phase, error?.code ?? null, error ? JSON.stringify(error) : null, iso(now), operationId]);
  if (rows.length === 0) throw new RuntimeControlError("invalid_input", `operation ${operationId} is not open`);
}

export type StartResult =
  | { outcome: "started"; operationId: number; outcomes: Record<string, SnapshotOutcome> }
  | { outcome: "no_snapshot" };

/**
 * One transaction (RC-7): restores each snapshot module unless the operator changed it since the snapshot; operator intent
 * always wins. Records a per-module outcome for every registered module and consumes the snapshot.
 */
export async function startAll(db: DbDriver, now?: Date): Promise<StartResult> {
  const t = iso(now);
  return db.transaction(async (tx) => {
    const open = (await tx.query<{ id: number; snapshot: string; created_at: string }>(
      "SELECT id, snapshot, created_at FROM runtime_control_operations WHERE consumed_at IS NULL"))[0];
    if (!open) return { outcome: "no_snapshot" as const };
    const snapshot = new Set<string>(JSON.parse(open.snapshot));
    const mods = await tx.query<{ module_key: string; desired_source: DesiredSource; desired_changed_at: string; registered_at: string }>(
      "SELECT module_key, desired_source, desired_changed_at, registered_at FROM runtime_modules ORDER BY module_key");
    const outcomes: Record<string, SnapshotOutcome> = {};
    for (const m of mods) {
      const changed = m.desired_source === "operator" && m.desired_changed_at > open.created_at;
      if (changed) outcomes[m.module_key] = "kept_operator_override";
      // Registered after the Stop and not touched by the operator: never part of this operation, so no restore and no outcome (stays null).
      else if (m.registered_at > open.created_at) continue;
      else if (snapshot.has(m.module_key)) {
        await tx.exec("UPDATE runtime_modules SET desired = 'on', desired_source = 'start_controller', desired_changed_at = ? WHERE module_key = ?", [t, m.module_key]);
        outcomes[m.module_key] = "restored";
      } else outcomes[m.module_key] = "kept_off";
    }
    // A snapshot module that is no longer registered cannot be restored; it is recorded, never guessed at.
    const known = new Set(mods.map((m) => m.module_key));
    const unregistered = [...snapshot].filter((k) => !known.has(k)).sort();
    await tx.exec(
      "UPDATE runtime_control_operations SET phase = 'completed', consumed_at = ?, open_slot = NULL, outcomes = ?, error_detail = ?, updated_at = ? WHERE id = ?",
      [t, JSON.stringify(outcomes), unregistered.length ? JSON.stringify({ unregistered }) : null, t, open.id]);
    return { outcome: "started" as const, operationId: open.id, outcomes };
  });
}

/**
 * Closes an unconsumed snapshot without restoring anything (e.g. the database was restored from a backup, so the snapshot no longer describes
 * the world). One transaction, idempotent, audited on the operation row (error_code snapshot_invalidated + reason); `desired` is not touched.
 */
export async function invalidateSnapshot(db: DbDriver, reason: string, now?: Date): Promise<{ invalidated: boolean; operationId: number | null }> {
  const t = iso(now);
  return db.transaction(async (tx) => {
    const open = (await tx.query<{ id: number }>("SELECT id FROM runtime_control_operations WHERE consumed_at IS NULL"))[0];
    if (!open) return { invalidated: false, operationId: null };
    await tx.exec(
      "UPDATE runtime_control_operations SET phase = 'completed', consumed_at = ?, open_slot = NULL, outcomes = '{}', error_code = 'snapshot_invalidated', error_detail = ?, updated_at = ? WHERE id = ?",
      [t, JSON.stringify({ reason }), t, open.id]);
    return { invalidated: true, operationId: open.id };
  });
}

/** Housekeeping: quiesce requests released before `before` are no longer evidence of anything. */
export async function pruneReleasedQuiesceRequests(db: DbDriver, before: Date): Promise<void> {
  await db.exec("DELETE FROM runtime_quiesce_requests WHERE released_at IS NOT NULL AND released_at < ?", [before.toISOString()]);
}

/** The process id and owned resources a module last reported (null when it never reported). */
export async function readModuleProcessState(db: DbDriver, moduleKey: string): Promise<{ pid: number | null; resources: string } | null> {
  return (await db.query<{ pid: number | null; resources: string }>("SELECT pid, resources FROM runtime_module_state WHERE module_key = ?", [moduleKey]))[0] ?? null;
}

export interface OperationRow { id: number; phase: string; created_at: string; error_code: string | null }

/** The Stop operation with this id, only while it is still open (not consumed by a Start). */
export async function readOpenOperationById(db: DbDriver, id: number): Promise<Omit<OperationRow, "id"> | null> {
  return (await db.query<Omit<OperationRow, "id">>("SELECT phase, created_at, error_code FROM runtime_control_operations WHERE id = ? AND consumed_at IS NULL", [id]))[0] ?? null;
}

/** The one open Stop operation, if any. */
export async function readOpenOperation(db: DbDriver): Promise<OperationRow | null> {
  return (await db.query<OperationRow>("SELECT id, phase, created_at, error_code FROM runtime_control_operations WHERE consumed_at IS NULL"))[0] ?? null;
}

/** The most recently consumed operation (the last Start), with its per-module outcomes. */
export async function readLastConsumedOperation(db: DbDriver): Promise<{ id: number; outcomes: string | null; error_code: string | null; error_detail: string | null; created_at: string; consumed_at: string } | null> {
  return (await db.query<{ id: number; outcomes: string | null; error_code: string | null; error_detail: string | null; created_at: string; consumed_at: string }>(
    "SELECT id, outcomes, error_code, error_detail, created_at, consumed_at FROM runtime_control_operations WHERE consumed_at IS NOT NULL ORDER BY consumed_at DESC, id DESC LIMIT 1"))[0] ?? null;
}

/** module_key -> registered_at for every registered module. */
export async function readRegistrations(db: DbDriver): Promise<Map<string, string>> {
  return new Map((await db.query<{ module_key: string; registered_at: string }>("SELECT module_key, registered_at FROM runtime_modules")).map((r) => [r.module_key, r.registered_at]));
}

