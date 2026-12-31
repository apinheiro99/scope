// src/observability-api/logging.ts — the Observability API's structured logging (Taiga SCOPE Issue #315).
//
// Not a logger of its own: a thin pino-shaped adapter over the shared `writeLogLineSafe` (src/logger.ts), so the
// existing `app.log.error(err)` calls in the routes (silent no-ops while Fastify ran with `logger: false`) land in
// `logs/observability-api-YYYY-MM-DD.jsonl` with the canonical fields. Per-request logging stays off: this API is
// polled constantly by the dashboard and a line per request would bury the events that matter.
import type { FastifyBaseLogger } from "fastify";
import { DbDriver } from "../db/driver.ts";
import { DEFAULT_POLICY, createLogger, readLoggingPolicy, type Level, type LoggingPolicy } from "../logger.ts";
import { maintenanceFenceActive } from "../maintenance/state.ts";
import { MAINTENANCE_COMPONENT } from "../maintenance/oplog.ts";

export const API_COMPONENT = "observability-api";
export const API_SERVICE = "scope-observability-api";

const apiLog = createLogger({ component: API_COMPONENT, service: API_SERVICE });
const maintenanceLog = createLogger({ component: MAINTENANCE_COMPONENT });

let policy: LoggingPolicy = DEFAULT_POLICY;
/** One id per process, so every line this API writes between two restarts can be told apart from the next boot. */
const PROCESS_RUN_ID = `${API_COMPONENT}-${Date.now().toString(36)}`;

/** pino call shapes: (msg) | (obj, msg?) | (err, msg?). Anything else is stringified rather than lost. */
function emit(level: Level, first: unknown, second?: unknown): void {
  let message = "";
  let metadata: Record<string, unknown> | undefined;
  let error: unknown;
  if (first instanceof Error) {
    error = first;
    message = typeof second === "string" ? second : first.message;
  } else if (typeof first === "string") {
    message = first;
  } else if (first && typeof first === "object") {
    const { err, ...rest } = first as { err?: unknown };
    if (err !== undefined) error = err;
    if (Object.keys(rest).length > 0) metadata = rest;
    message = typeof second === "string" ? second : error instanceof Error ? error.message : "";
  } else {
    message = String(first);
  }
  apiLog.write({
    runId: PROCESS_RUN_ID,
    event: level === "ERROR" || level === "CRITICAL" ? "api.error" : "api.event",
    level,
    status: level === "ERROR" || level === "CRITICAL" ? "failed" : "info",
    message,
    metadata,
    error,
    policy,
  });
}

/** The object Fastify takes as `loggerInstance`. `child()` returns the same logger: no request-scoped bindings are used. */
export const apiLogger: FastifyBaseLogger = {
  level: "info",
  trace: (a: unknown, b?: unknown) => emit("DEBUG", a, b),
  debug: (a: unknown, b?: unknown) => emit("DEBUG", a, b),
  info: (a: unknown, b?: unknown) => emit("INFO", a, b),
  warn: (a: unknown, b?: unknown) => emit("WARN", a, b),
  error: (a: unknown, b?: unknown) => emit("ERROR", a, b),
  fatal: (a: unknown, b?: unknown) => emit("CRITICAL", a, b),
  silent: () => {},
  child: () => apiLogger,
} as unknown as FastifyBaseLogger;

/** Lifecycle line of the API process itself (boot, backup-scheduler failure, fatal exit). */
export function logApiEvent(event: string, level: Level, message: string, extra: { status?: "started" | "completed" | "failed" | "skipped" | "info"; error?: unknown; metadata?: Record<string, unknown> } = {}): void {
  apiLog.write({ runId: PROCESS_RUN_ID, event, level, message, policy, ...extra });
}

/**
 * Applies the live logging policy (runtime_settings, same source the schedulers read) and prunes this process's log
 * components. The API is the long-lived process that writes `maintenance-*` (scheduled backups) as well as its own
 * file, so it owns their retention. Skipped while a maintenance fence is up: the database file may be mid-restore.
 */
export async function refreshLoggingPolicyAndPrune(dbPath: string): Promise<void> {
  if (!maintenanceFenceActive()) {
    let db: DbDriver | undefined;
    try {
      db = new DbDriver(dbPath);
      policy = await readLoggingPolicy(db);
    } catch {
      // keep the previous policy; a missing table or a locked file must not stop the API
    } finally {
      await db?.close().catch(() => {});
    }
  }
  for (const log of [apiLog, maintenanceLog]) log.prune(policy.retentionDays);
}

export const LOG_POLICY_REFRESH_MS = 6 * 60 * 60 * 1000;
