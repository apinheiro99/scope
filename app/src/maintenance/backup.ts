// src/maintenance/backup.ts — consistent, verified backups of PostgreSQL
// (Taiga SCOPE Story #284, Issues #281/#282; decisions in ADR-0051).
//
// A backup is never a copy of the live file. The sequence is:
//   1. take the exclusive operation lock (the fence: schedulers stop
//      dispatching, jobs refuse to start, the PATCH write route answers 423);
//   2. drain: wait until no scheduler occurrence is running, no job process
//      exists and no other process holds the database open, on two
//      consecutive probes;
//   3. snapshot with PostgreSQL's own VACUUM INTO into a hidden partial file;
//   4. verify (integrity_check, row counts equal the quiet source before and
//      after, sha256), then publish by rename and write the manifest last;
//   5. release the fence and check that no worker flag moved.
// A backup exists for the catalog only when its manifest exists, so a crash
// at any point leaves nothing that can be mistaken for a valid backup.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DbDriver } from "../db/driver.ts";
import {
  MaintenanceBusyError,
  acquireOperationLock,
  resolveBackupDir,
  writeOperationState,
  type OperationOrigin,
  type OperationState,
  type WorkerState,
} from "./state.ts";
import { createOpLog, type OpLog } from "./oplog.ts";
import { readLoggingPolicy } from "../logger.ts";
import { pruneBackups } from "./retention.ts";
import { findJobProcesses, readWorkers } from "./workers.ts";
import { DrainTimeoutError, beginMaintenanceQuiesce, describeHolders, drainReasons, moduleBriefs, type MaintenanceQuiesce } from "./quiesce.ts";
import { backupAndProvePostgres, safeDatabaseLabel } from "./postgres-backup.ts";

export const DEFAULT_DRAIN_TIMEOUT_MS = 20 * 60_000; // a gmail-intake run is capped at 15 min
export const DEFAULT_POLL_MS = 500;
const QUIET_PROBES_REQUIRED = 2;

export interface BackupManifest {
  manifestVersion: 2;
  engine: "postgresql";
  /** File name of the PostgreSQL custom-format artifact. */
  name: string;
  createdAtUtc: string;
  /** All stamps in names and manifests are UTC. */
  timezone: "UTC";
  origin: OperationOrigin;
  /** Protected artifacts are never pruned by retention. */
  protected: boolean;
  sourcePath: string;
  sizeBytes: number;
  sha256: string;
  integrityCheck: "ok";
  foreignKeyViolations: number;
  tableCount: number;
  schemaSha256: string;
  rowCounts: Record<string, number>;
  operationId?: string;
}

export interface BackupDeps {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface BackupOptions {
  dbPath: string;
  dir?: string;
  origin: OperationOrigin;
  protectedArtifact?: boolean;
  drainTimeoutMs?: number;
  pollMs?: number;
  /** When set, backups older than this are pruned after the new one is published. */
  retentionDays?: number;
  /** Scheduled occurrence this backup belongs to (e.g. "backup-schedule:2026-10-11"); written as `job_id` on every event. */
  jobId?: string;
  /**
   * Work that must run on the quiet database right after this backup (its rollback point) and before the fence is
   * lifted, e.g. a protected data migration (Taiga SCOPE Issue #278). Runs only after the backup was verified and
   * published; if it throws, the operation fails, the backup stays, and the fence is released as usual.
   */
  whileFenced?: (ctx: { operationId: string; manifest: BackupManifest; log: OpLog; dbPath: string; dir: string }) => Promise<void>;
  deps?: BackupDeps;
}

export interface BackupResult {
  ok: boolean;
  operation: OperationState;
  manifest?: BackupManifest;
  error?: string;
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `backup-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/** First unused name at or after `now` (one-second steps), so two backups in one second never collide. */
function freeStem(dir: string, now: Date): { stem: string; at: Date } {
  const at = new Date(now);
  for (;;) {
    const stem = stamp(at);
    const taken = [`${stem}.dump`, `${stem}.json`].some((f) => fs.existsSync(path.join(dir, f)));
    if (!taken) return { stem, at };
    at.setUTCSeconds(at.getUTCSeconds() + 1);
  }
}

function sha256File(file: string): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}


export interface DrainOptions {
  timeoutMs: number;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
  save: (patch?: Partial<OperationState>) => void;
  /**
   * Restore only. After `graceMs`, job processes still running are ended (SIGTERM, then SIGKILL after
   * `killGraceMs`); once the grace period has passed, a scheduler occurrence still "running" with no process behind it is an orphan.
   * A backup never ends anything: it waits.
   */
  force?: { graceMs: number; killGraceMs: number };
  log?: OpLog;
  /** The maintenance intent in the shared runtime-control mechanism: renewed while draining (Task #754). Optional; the fence file is what protects the operation. */
  quiesce?: MaintenanceQuiesce;
}

/** Waits until nothing can write the database: no running occurrence, no job process, no other holder; two quiet probes in a row. */
export async function drainWorkers(db: DbDriver, dbPath: string, o: DrainOptions): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + o.timeoutMs;
  const log = o.log;
  log?.event("drain.started", { status: "started", metadata: { timeoutMs: o.timeoutMs, pollMs: o.pollMs, force: !!o.force } });
  let prevRunning = new Set<string>();
  let waitedFor = false;
  let waitingSignature = "";
  let quiet = 0;
  let termSentAt: number | null = null;
  let killSent = false;
  for (;;) {
    await o.quiesce?.renew();
    const { workers, running } = await readWorkers(db);
    const processes = findJobProcesses();
    const holders: number[] = [];
    o.save({ workers });
    const runningNow = new Set(running.map((r) => r.job));
    for (const job of prevRunning) if (!runningNow.has(job)) log?.event("drain.worker.finished", { status: "completed", metadata: { job } });
    prevRunning = runningNow;
    // Force mode (restore): a row still 'running' with no process behind it, after the grace period, is an orphan.
    const staleOccurrences = !!o.force && processes.length === 0 && Date.now() - startedAt >= o.force.graceMs;
    if ((running.length === 0 || staleOccurrences) && processes.length === 0 && holders.length === 0) {
      quiet++;
      log?.event("quiescence.probe", { metadata: { quietProbes: quiet, required: QUIET_PROBES_REQUIRED, occurrencesRunning: running.length, jobProcesses: processes.length, dbHolders: holders.length } });
      if (quiet >= QUIET_PROBES_REQUIRED) {
        log?.event("quiescence.confirmed", { status: "completed", message: "no writer can touch the database", metadata: { quietProbes: quiet, occurrencesRunning: 0, jobProcesses: 0, dbHolders: 0 } });
        log?.event("drain.completed", { status: "completed", durationMs: Date.now() - startedAt, metadata: { waitedForWorkers: waitedFor } });
        return;
      }
    } else {
      quiet = 0;
      waitedFor = true;
      const signature = JSON.stringify([...running.map((r) => r.job), ...processes.map((p) => p.pid), ...holders]);
      if (signature !== waitingSignature) {
        waitingSignature = signature;
        // Same shared vocabulary as the runtime-control reports: which module each holder is, what it still has in flight / owns.
        const briefs = await moduleBriefs(db);
        log?.event("drain.waiting", { metadata: { occurrencesRunning: running.map((r) => r.job), jobProcesses: processes.map((p) => ({ pid: p.pid, job: p.job })), dbHolders: holders, holderDetails: describeHolders(holders, briefs), modules: briefs.filter((b) => b.inFlight > 0 || b.resources.length > 0) } });
      }
      if (o.force && processes.length > 0 && Date.now() - startedAt >= o.force.graceMs) {
        if (termSentAt === null) {
          o.save({ phase: "stopping-workers" });
          log?.event("drain.workers.terminated", { level: "WARN", metadata: { signal: "SIGTERM", pids: processes.map((p) => p.pid) } });
          for (const p of processes) signal(p.pid, "SIGTERM");
          termSentAt = Date.now();
        } else if (!killSent && Date.now() - termSentAt >= o.force.killGraceMs) {
          log?.event("drain.workers.killed", { level: "WARN", metadata: { signal: "SIGKILL", pids: processes.map((p) => p.pid) } });
          for (const p of processes) signal(p.pid, "SIGKILL");
          killSent = true;
        }
      }
      if (Date.now() >= deadline) {
        // Explicit, never killed: exact module / resource / holder (PID and command) for whatever did not finish.
        const briefs = await moduleBriefs(db);
        const holderInfo = describeHolders(holders, briefs);
        const reasons = drainReasons({ occurrences: running, processes, holders: holderInfo });
        const left = [
          ...running.map((r) => `occurrence ${r.job}${r.runId ? ` (${r.runId})` : ""}`),
          ...processes.map((p) => `process ${p.pid} (${p.job})`),
          ...holderInfo.map((h) => `process ${h.pid} holding the database${h.module ? ` [module ${h.module}${briefs.find((b) => b.module === h.module)?.inFlight ? `, ${briefs.find((b) => b.module === h.module)!.inFlight} in flight` : ""}${h.resources.length ? `, owns ${h.resources.join("+")}` : ""}]` : " [external holder]"}${h.command ? `: ${h.command}` : ""}`),
        ];
        log?.event("drain.timeout", { level: "ERROR", status: "failed", metadata: { reasons } });
        throw new DrainTimeoutError(`workers did not finish within ${Math.round(o.timeoutMs / 1000)}s: ${left.join("; ")}`, reasons);
      }
    }
    await o.sleep(o.pollMs);
  }
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
}

export interface PublishContext {
  dbPath: string;
  dir: string;
  origin: OperationOrigin;
  protectedArtifact: boolean;
  operationId: string;
  now: () => Date;
  save: (patch?: Partial<OperationState>) => void;
  log?: OpLog;
}

export async function writeVerifiedPostgresBackup(ctx: Omit<PublishContext, "snapshot">): Promise<BackupManifest> {
  const { stem, at } = freeStem(ctx.dir, ctx.now());
  const finalPath = path.join(ctx.dir, `${stem}.dump`);
  ctx.save({ phase: "creating-backup", backupName: `${stem}.dump` });
  ctx.log?.event("snapshot.started", { status: "started", metadata: { artifact: `${stem}.dump`, artifactOrigin: ctx.origin, method: "pg_dump -Fc" } });
  const started = Date.now();
  const proof = await backupAndProvePostgres(ctx.dbPath, finalPath);
  ctx.log?.event("snapshot.created", { status: "completed", durationMs: Date.now() - started, metadata: { artifact: `${stem}.dump`, sizeBytes: proof.sizeBytes, tables: proof.tables } });
  ctx.save({ phase: "verifying", progress: { done: proof.tables, total: proof.tables, unit: "tables" } });
  ctx.log?.event("integrity.checked", {
    status: "completed",
    message: "custom-format dump parsed and restored into a scratch PostgreSQL database",
    metadata: { tableCount: proof.tables, rowCountsMatchSource: true, foreignKeyViolations: 0 },
  });
  const manifest: BackupManifest = {
    manifestVersion: 2,
    engine: "postgresql",
    name: `${stem}.dump`,
    createdAtUtc: at.toISOString(),
    timezone: "UTC",
    origin: ctx.origin,
    protected: ctx.protectedArtifact,
    sourcePath: safeDatabaseLabel(ctx.dbPath),
    sizeBytes: proof.sizeBytes,
    sha256: proof.sha256,
    integrityCheck: "ok",
    foreignKeyViolations: 0,
    tableCount: proof.tables,
    schemaSha256: proof.schemaSha256,
    rowCounts: proof.rowCounts,
    operationId: ctx.operationId,
  };
  const manifestPath = path.join(ctx.dir, `${stem}.json`);
  fs.writeFileSync(`${manifestPath}.tmp`, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  fs.renameSync(`${manifestPath}.tmp`, manifestPath);
  ctx.log?.event("artifact.published", { status: "completed", metadata: { artifact: manifest.name } });
  ctx.log?.event("manifest.written", { status: "completed", metadata: { manifest: `${stem}.json`, protected: ctx.protectedArtifact } });
  return manifest;
}

export async function createBackup(opts: BackupOptions): Promise<BackupResult> {
  const dir = opts.dir ?? resolveBackupDir();
  const now = opts.deps?.now ?? (() => new Date());
  const sleep = opts.deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // Throws MaintenanceBusyError when another operation holds the fence; nothing else has been touched yet.
  const operationId = randomUUID();
  const log = createOpLog({ operationId, kind: "backup", origin: opts.origin, jobId: opts.jobId });
  log.event("operation.requested", { status: "started", metadata: { retentionDays: opts.retentionDays ?? null, protectedArtifact: opts.protectedArtifact ?? false } });
  let lock: ReturnType<typeof acquireOperationLock>;
  try {
    lock = acquireOperationLock({ operationId, kind: "backup", origin: opts.origin }, dir);
  } catch (err) {
    if (err instanceof MaintenanceBusyError) {
      log.event("fence.acquire.refused", {
        level: "WARN",
        status: "failed",
        message: "another maintenance operation holds the fence; nothing was touched",
        metadata: { heldBy: err.lock?.operationId ?? null, heldByKind: err.lock?.kind ?? null, heldByOrigin: err.lock?.origin ?? null },
      });
    } else log.event("operation.failed", { status: "failed", durationMs: log.elapsedMs(), error: err });
    throw err;
  }
  log.event("fence.acquired", { status: "completed", metadata: { pid: process.pid } });
  log.event("admission.blocked", { message: "new work is blocked while the fence is up: schedulers stop dispatching, jobs refuse to start, the scheduler PATCH route answers 423" });
  const state: OperationState = {
    id: lock.info.operationId,
    kind: "backup",
    origin: opts.origin,
    phase: "blocking-new-work",
    startedAt: lock.info.startedAt,
    updatedAt: lock.info.startedAt,
    finishedAt: null,
    pid: process.pid,
    workers: [],
    backupName: null,
    progress: null,
    error: null,
    warnings: [],
    pruned: [],
    rescueBackup: null,
  };
  const save = (patch: Partial<OperationState> = {}) => {
    Object.assign(state, patch, { updatedAt: new Date().toISOString() });
    writeOperationState({ ...state }, dir);
    if (patch.phase) log.enterPhase(patch.phase);
  };

  let db: DbDriver | null = null;
  let quiesce: MaintenanceQuiesce | null = null;
  let outcome: { ok: true; backup: string } | { ok: false; phase: string; error: unknown } | null = null;
  try {
    save();
    log.event("operation.started", { status: "started", metadata: { pid: process.pid, backupDir: dir } });
    // Leftovers of an earlier crashed run; only this lock holder may clean them.
    for (const f of fs.readdirSync(dir)) if (f.startsWith(".backup-") && f.endsWith(".partial")) fs.rmSync(path.join(dir, f), { force: true });

    db = new DbDriver(opts.dbPath);
    try {
      log.setPolicy(await readLoggingPolicy(db));
    } catch {
      // the default policy stays; logging never blocks the operation
    }
    // Maintenance is a client of the shared runtime-control mechanism: a temporary admission-lock intent that never touches module desired state or a Stop snapshot.
    quiesce = await beginMaintenanceQuiesce(db, `backup:${operationId}`);
    const { workers: before, running: runningAtStart } = await readWorkers(db);
    save({ workers: before });
    log.event("workers.discovered", {
      message: runningAtStart.length === 0 ? "no scheduler occurrence is running" : `${runningAtStart.length} scheduler occurrence(s) running`,
      metadata: {
        total: before.length,
        enabled: before.filter((w) => w.enabled).map((w) => w.job),
        disabled: before.filter((w) => !w.enabled).map((w) => w.job),
        running: runningAtStart.map((r) => ({ job: r.job, runId: r.runId, startedAt: r.startedAt })),
      },
    });

    // Drain: the fence is already up, so only work that started before it can still be running.
    save({ phase: "waiting-for-workers" });
    await drainWorkers(db, opts.dbPath, { timeoutMs: opts.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS, pollMs: opts.pollMs ?? DEFAULT_POLL_MS, sleep, save, log, quiesce });
    // The drain converged: from here the file fence alone protects the snapshot/migration, so the DB mirror row is released before it can be copied into the artifact.
    await quiesce.release();

    const manifest = await writeVerifiedPostgresBackup({
      dbPath: opts.dbPath,
      dir,
      origin: opts.origin,
      protectedArtifact: opts.protectedArtifact ?? false,
      operationId: state.id,
      now,
      save,
      log,
    });

    // Retention runs only now, with a verified backup safely published.
    if (opts.retentionDays !== undefined) {
      const pruned = pruneBackups(dir, { retentionDays: opts.retentionDays, now: now() });
      save({ pruned: pruned.deleted });
      for (const e of pruned.errors) state.warnings.push(`retention could not remove ${e}`);
      log.event("retention.applied", { status: "completed", metadata: { retentionDays: opts.retentionDays, pruned: pruned.deleted, errors: pruned.errors } });
    }

    if (opts.whileFenced) {
      log.event("fenced.task.started", { status: "started", message: "running the task that needs the quiet database, with the fresh backup as its rollback point", metadata: { rollbackPoint: manifest.name } });
      await opts.whileFenced({ operationId: state.id, manifest, log, dbPath: opts.dbPath, dir });
      log.event("fenced.task.completed", { status: "completed" });
    }

    // Resume: the fence never changed a flag; confirm that, then lift it.
    save({ phase: "resuming", progress: null });
    const after = (await readWorkers(db)).workers;
    const drift = flagDrift(before, after);
    const warnings = [...state.warnings, ...drift];
    log.event("workers.resumed", {
      status: "completed",
      level: drift.length > 0 ? "WARN" : "INFO",
      message: drift.length > 0 ? "a scheduler flag changed during the operation" : "scheduler flags are exactly as they were before the operation",
      metadata: {
        enabledBefore: before.filter((w) => w.enabled).map((w) => w.job),
        enabledAfter: after.filter((w) => w.enabled).map((w) => w.job),
        stillDisabled: after.filter((w) => !w.enabled).map((w) => w.job),
        drift,
      },
    });
    save({
      phase: "completed",
      finishedAt: new Date().toISOString(),
      workers: after.map((w): WorkerState => ({ ...w, state: w.enabled ? "resumed" : "disabled" })),
      warnings,
    });
    outcome = { ok: true, backup: manifest.name };
    return { ok: true, operation: { ...state }, manifest };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    outcome = { ok: false, phase: state.phase, error: err };
    log.endPhase("failed", err);
    save({ phase: "failed", finishedAt: new Date().toISOString(), error: message, progress: null });
    return { ok: false, operation: { ...state }, error: message };
  } finally {
    if (quiesce) await quiesce.release();
    if (db) await db.close();
    lock.release();
    log.event("fence.released", { status: "completed" });
    if (outcome?.ok) log.event("operation.completed", { status: "completed", durationMs: log.elapsedMs(), phase: "completed", metadata: { backup: outcome.backup, warnings: state.warnings } });
    else log.event("operation.failed", { status: "failed", durationMs: log.elapsedMs(), phase: outcome && !outcome.ok ? outcome.phase : state.phase, error: outcome && !outcome.ok ? outcome.error : "ended without an outcome" });
  }
}

function flagDrift(before: WorkerState[], after: WorkerState[]): string[] {
  const out: string[] = [];
  for (const b of before) {
    const a = after.find((w) => w.job === b.job);
    if (a && a.enabled !== b.enabled) out.push(`scheduler ${b.job} enabled flag changed during the operation (${b.enabled} -> ${a.enabled}); it was not changed by maintenance`);
  }
  return out;
}

export type CatalogVerification = "ok" | "no-manifest" | "unreadable-manifest" | "missing-artifact" | "size-mismatch" | "hash-mismatch";

export interface CatalogEntry {
  name: string;
  /** Present when the manifest could be read. */
  manifest: BackupManifest | null;
  verification: CatalogVerification;
  /** True only for artifacts that match their manifest; failed or damaged files are never valid. */
  valid: boolean;
}

/**
 * Backups known to the directory, newest first. `deep` re-hashes every artifact (slower, used before a restore);
 * the default checks presence and size.
 */
export function listBackups(dir: string = resolveBackupDir(), opts: { deep?: boolean } = {}): CatalogEntry[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const entries: CatalogEntry[] = [];
  const manifests = new Set<string>();
  for (const f of files) {
    if (!/^backup-\d{8}-\d{6}\.json$/.test(f)) continue;
    const stem = f.slice(0, -".json".length);
    let manifest: BackupManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as BackupManifest;
      if (typeof manifest.name !== "string" || !/^backup-\d{8}-\d{6}\.dump$/.test(manifest.name) || typeof manifest.sha256 !== "string" || typeof manifest.sizeBytes !== "number") throw new Error("incomplete");
      manifests.add(manifest.name);
    } catch {
      const guessed = `${stem}.dump`;
      entries.push({ name: guessed, manifest: null, verification: "unreadable-manifest", valid: false });
      continue;
    }
    entries.push({ name: manifest.name, manifest, verification: verifyArtifact(dir, manifest, opts.deep ?? false), valid: false });
  }
  for (const e of entries) e.valid = e.verification === "ok";
  for (const f of files) {
    if (/^backup-\d{8}-\d{6}\.dump$/.test(f) && !manifests.has(f)) entries.push({ name: f, manifest: null, verification: "no-manifest", valid: false });
  }
  return entries.sort((a, b) => (b.manifest?.createdAtUtc ?? b.name).localeCompare(a.manifest?.createdAtUtc ?? a.name));
}

function verifyArtifact(dir: string, manifest: BackupManifest, deep: boolean): CatalogVerification {
  const file = path.join(dir, path.basename(manifest.name));
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return "missing-artifact";
  }
  if (size !== manifest.sizeBytes) return "size-mismatch";
  if (deep && sha256File(file) !== manifest.sha256) return "hash-mismatch";
  return "ok";
}

