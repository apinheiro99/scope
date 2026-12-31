// src/maintenance/oplog.ts — structured lifecycle events for backup and
// restore operations (Taiga SCOPE Story #309, Issues #305/#304).
//
// Not a logger of its own: every line goes through the shared
// `writeLogLineSafe` (src/logger.ts) under component "maintenance", one JSONL
// file per day at `<app>/logs/maintenance-YYYY-MM-DD.jsonl`. `operation_id`
// (also written as `runId`) is the same id the lock, `operation.json` and the
// manifest carry, so `grep <id> logs/maintenance-*.jsonl` returns the whole
// lifecycle. The log complements the state files; it is never read back to
// decide anything (ADR-0033).
//
// Only facts are recorded: an event exists because the code passed that
// point, never to describe a step that was skipped as if it had happened.
import { DEFAULT_POLICY, createLogger, type Level, type LoggingPolicy, type WriteLogLineInput } from "../logger.ts";

export const MAINTENANCE_COMPONENT = "maintenance";
export const MAINTENANCE_SERVICE = "scope-maintenance";

const maintenanceLog = createLogger({ component: MAINTENANCE_COMPONENT, service: MAINTENANCE_SERVICE });

export interface OpEventInput {
  level?: Level;
  phase?: string;
  status?: WriteLogLineInput["status"];
  message?: string;
  metadata?: Record<string, unknown>;
  error?: unknown;
  durationMs?: number;
}

export interface OpLog {
  readonly operationId: string;
  event(name: string, input?: OpEventInput): void;
  /** Moves to a new phase: closes the previous one (with its duration) and opens this one. Terminal phases only close. */
  enterPhase(phase: string): void;
  /** Closes the open phase as completed or failed. */
  endPhase(status: "completed" | "failed", error?: unknown): void;
  setPolicy(policy: LoggingPolicy): void;
  /** Milliseconds since the operation was requested. */
  elapsedMs(): number;
}

export interface OpLogOptions {
  operationId: string;
  kind: string;
  origin: string;
  jobId?: string;
}

/** The error text that goes to disk: name and message only — no stack, redacted again by the shared logger. */
export function sanitizeError(err: unknown): { name: string; message: string } {
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { name: "Error", message: String(err) };
}

export function createOpLog(o: OpLogOptions): OpLog {
  const startedAt = Date.now();
  let policy: LoggingPolicy = DEFAULT_POLICY;
  let open: { phase: string; at: number } | null = null;

  const event: OpLog["event"] = (name, input = {}) => {
    const level = input.level ?? (input.status === "failed" ? "ERROR" : "INFO");
    maintenanceLog.write({
      runId: o.operationId,
      operationId: o.operationId,
      jobId: o.jobId,
      event: name,
      level,
      phase: input.phase ?? open?.phase,
      status: input.status ?? "info",
      durationMs: input.durationMs,
      message: input.message ?? name,
      metadata: { kind: o.kind, origin: o.origin, ...input.metadata },
      error: input.error === undefined ? undefined : sanitizeError(input.error),
      policy,
    });
  };

  const endPhase: OpLog["endPhase"] = (status, error) => {
    if (!open) return;
    const { phase, at } = open;
    open = null;
    event(`phase.${status}`, { phase, status, durationMs: Date.now() - at, error });
  };

  return {
    operationId: o.operationId,
    event,
    endPhase,
    enterPhase(phase) {
      if (open?.phase === phase) return;
      endPhase("completed");
      if (phase === "completed" || phase === "failed") return;
      open = { phase, at: Date.now() };
      event("phase.started", { phase, status: "started" });
    },
    setPolicy(p) {
      policy = p;
    },
    elapsedMs: () => Date.now() - startedAt,
  };
}

/**
 * A job program or write route was refused because a maintenance fence is up. Logged under the id of the
 * operation that holds the fence, so the blocked attempt appears inside that operation's history.
 */
export function logAdmissionRefused(holder: { operationId: string; kind: string; origin: string } | null, who: string): void {
  const id = holder?.operationId ?? "unreadable-lock";
  createOpLog({ operationId: id, kind: holder?.kind ?? "unknown", origin: holder?.origin ?? "unknown" }).event("admission.refused", {
    level: "WARN",
    status: "info",
    message: `${who} was refused: database maintenance in progress`,
    metadata: { refused: who },
  });
}
