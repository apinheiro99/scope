// Structured operational logging for Email intake (product name; Gmail is
// the current provider — see Taiga Story "Polish Health UX and add Email
// intake structured diagnostics", ref #375).
//
// Format: JSONL, one event per line, one file per calendar day, at
// logs/email-intake-YYYY-MM-DD.jsonl. Every line carries a
// runId so a single run's events can be filtered out of a day that may
// contain several runs. Never log secrets — redact() is always applied to
// metadata/error before the line is written (REDACTION_ENABLED is a
// reserved on/off switch for a future config surface; it is always true
// today, never silently disabled).
//
// Retention is by day count only (no separate "max files" knob): anything
// older than RETENTION_DAYS is deleted by pruneOldLogs(), called at job
// start and job end by the caller.
import { redact as sharedRedact, createLogger, LEVELS as SHARED_LEVELS } from "../src/logger.ts";
import type { WriteLogLineInput } from "../src/logger.ts";

export const COMPONENT = "email-intake";
/** Per-message decision trail written by gmail-intake.ts (logs/gmail-intake-audit-YYYY-MM-DD.jsonl); pruned with the same retention. */
export const AUDIT_COMPONENT = "gmail-intake-audit";
// Directory, naming and isolation (SCOPE_LOG_DIR) belong to src/logger.ts; both files are plain components of it.
const emailLog = createLogger({ component: COMPONENT, mirror: false });
const auditLog = createLogger({ component: AUDIT_COMPONENT, service: "scope-gmail-intake", mirror: false });
// Story #5/Task #23: this is now just the fallback used when no
// runtime_settings-backed policy is supplied — the shared module (Task #24
// wiring) is what actually reads log_retention_days live.
export const RETENTION_DAYS = 7;
// Reserved for a future config surface — redaction itself is always on;
// this constant does not gate anything yet, it documents intent. See
// src/logger.ts's module header for why redaction is never togglable.
export const REDACTION_ENABLED = true;

export const LEVELS = SHARED_LEVELS;

// Known step names (Steps to log at minimum, per product spec). Not
// enforced — a caller may log an unlisted step — but every step this
// module's own callers use should be one of these, kept as documentation
// and to make `grep`-ability predictable in the log viewer.
export const STEPS = ([
  "job.start",
  "config.loaded",
  "provider.selected",
  "credentials.check",
  "email.query.start",
  "email.query.result",
  "message.process.start",
  "message.process.result",
  "dedup.result",
  "application.created",
  "application.updated",
  "application.skipped",
  "job.finish",
  "job.error",
] as const);

// Redaction now lives in the shared module (src/logger.ts) — re-exported
// here so existing callers of `logger.redact()` keep working unchanged.
export const redact = sharedRedact;

let runCounter = 0;
/** e.g. "email-intake-20260828-170004-a1b2" */
export function generateRunId(date: Date = new Date()) {
  const stamp = date.toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
  runCounter = (runCounter + 1) % 0xffff;
  const rand = (Math.floor(Math.random() * 0xffff) ^ runCounter).toString(16).padStart(4, "0");
  return `${COMPONENT}-${stamp}-${rand}`;
}

/** Truncates + strips a subject line to something safe to persist —
 *  never a full email body. */
export function sanitizeSubject(subject: unknown, maxLen = 120): string {
  if (!subject) return "";
  const clean = String(subject).replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

/** Masks a sender address to domain + first-char-of-local-part, e.g.
 *  "j***@greenhouse.io" — never the full address. */
export function maskSender(fromHeader: unknown): string {
  if (!fromHeader) return "";
  const m = /([^\s<@]+)@([^\s>]+)/.exec(String(fromHeader));
  if (!m) return "[unrecognized-sender]";
  const [, local, domain] = m;
  return `${local[0] ?? "?"}***@${domain}`;
}

/**
 * Appends one structured event line via the shared logger (src/logger.ts).
 * `runId` is required on every line per spec. `metadata`/`error` are
 * redacted before serialization — callers should still avoid passing raw
 * bodies/tokens in the first place, this is defense in depth, not a
 * license to log secrets.
 */
export function logEvent({ runId, level, step, message, metadata, error, ts, date, policy }: Omit<WriteLogLineInput, "logDir" | "component">) {
  if (!runId) throw new Error("email-intake-logger: runId is required on every line");
  // Best-effort: an unusable log directory must never take the run down (Taiga Story #131, Issue #149).
  // No stdout mirror here: this component's runs already print their own console output.
  return emailLog.write({ runId, level, step, message, metadata, error, ts, date, policy }) ?? undefined;
}

/** Deletes any email-intake-*.jsonl file older than `retentionDays`
 *  (defaults to RETENTION_DAYS when the caller has no live
 *  runtime_settings-backed policy), measured by the date encoded in its
 *  filename (not mtime, so a file copied/touched later doesn't survive
 *  past its real day). Safe no-op if the directory doesn't exist yet.
 *  Retention is purely by day count — no separate max-file-count knob.
 *  Task #24 (gmail-intake-scheduler.ts) passes a live `retentionDays` read
 *  from `runtime_settings` via `readLoggingPolicy()`. */
export function pruneOldLogs(now: Date = new Date(), retentionDays: number = RETENTION_DAYS) {
  return emailLog.prune(retentionDays, now);
}

/** One per-message decision of a Gmail intake run, through the audit trail logger. */
export function logAuditDecision(runId: string, fields: Record<string, unknown>, ts?: string) {
  return auditLog.write({
    runId,
    event: "message.decision",
    level: fields.decision === "error" ? "ERROR" : "INFO",
    message: String(fields.decision ?? ""),
    metadata: fields,
    ts,
  });
}

/** Same retention for the decision trail. */
export function pruneAuditLogs(now: Date = new Date(), retentionDays: number = RETENTION_DAYS) {
  return auditLog.prune(retentionDays, now);
}

/** Lists available day-files, most recent first. */
export function listLogFiles() {
  return emailLog.list();
}
