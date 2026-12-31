// src/logger.ts — SCOPE shared logger: the one structured logging path with
// redaction and retention every component uses (Taiga SCOPE Story #5 / Task
// #23, ADR-0033, ADR-0034). Extracted from `lib/email-intake-logger.ts`,
// which had the only working redact()/retention pair in the system — this
// module generalizes it so a second, competing policy never gets invented.
//
// Format: JSONL, one event per line, one file per OPERATIONAL day on the server/container clock (src/system-time.ts;
// Taiga SCOPE Task #879), at `<logDir>/<component>-YYYY-MM-DD.jsonl`.
// The file rotates at server-local midnight. Inside a line, `ts` is written on the SAME clock with its real offset
// (e.g. 2026-10-11T23:15:00.000-04:00), so the stamp and the file name agree.
// Files written before 2026-10-12 were named by the UTC day and stamped in UTC; they stay readable.
// Logs are debug narrative, never the source of an operational fact (ADR-0033) — callers that need to know
// "did the last run succeed" must read that from the database, not by
// parsing a line out of a file this module wrote.
//
// Canonical event contract (Taiga SCOPE Story #309, Issue #305). Every line
// carries `ts`, `level`, `component`, `runId`, `message`, `metadata`; an
// operational event may add, only when meaningful: `service` (process/unit
// that emitted it), `event` (dotted name, e.g. "backup.drain.completed"),
// `operation_id` (correlation id across one operation; callers set `runId` to
// the same value so existing readers keep working), `job_id` (scheduler job or
// occurrence), `phase`, `status` ("started" | "completed" | "failed" |
// "skipped" | "info"), `duration_ms` and a redacted `error`. Rotation is the
// per-day file; retention is `pruneLogsByRetention`; redaction is always on.
// `writeLogLineSafe` is the path services use: it never throws (an unusable
// log directory is warned once on stderr, the operation continues) and can
// mirror each written line to stdout (INFO and below) / stderr (WARN and
// above) so systemd --user's journal/file capture sees the same JSONL; set
// SCOPE_LOG_STDOUT=0 to turn the mirror off. Files stay the durable history.
//
// Final consolidation (Taiga Story #325, Issue #324): this is the ONLY module that
// touches the log filesystem. It also owns the one directory resolver
// (`resolveLogDir`, read at call time so import order can never capture a real
// path before a test isolates it), the per-file size cap and the stream
// capture used for processes whose raw stdout/stderr must be persisted
// (`captureStream`). Components never build a log path: they call
// `createLogger({ component, service, jobId })` and the module decides where,
// how and for how long. Every persisted SCOPE log is JSONL, so there is no
// `.log` format left to coexist with it.
//
// Policy (level, redaction on/off, retention days) is read from the new
// migration-owned `runtime_settings` table (Taiga Story #4) via `DbDriver` —
// never from a hardcoded constant. See `readLoggingPolicy()`.
//
// Redaction is intentionally NOT gated by the `log_redaction_enabled`
// runtime_settings flag: that flag is read and reported (callers can log or
// act on its value), but secret-shaped keys/values are always stripped
// before a line reaches disk, matching the inherited behavior of
// `email-intake-logger.ts`'s `REDACTION_ENABLED` (documented there as
// "reserved... redaction itself is always on"). ADR-0034's framing — secrets
// must never reach disk in the clear — makes this a hard invariant, not a
// togglable feature; a config knob that could turn off the only protection
// standing between a stack trace and a leaked credential is not a decision
// this Task reopens on its own.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DbDriver } from "./db/driver.ts";
import { addCalendarDays, systemDay, systemTimestamp } from "./system-time.ts";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The one log-directory resolver. `SCOPE_LOG_DIR` is the isolation override (tests set it; child processes inherit
 * it); otherwise `<app>/logs`. Always called at write time, never cached at import time.
 */
export function resolveLogDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SCOPE_LOG_DIR || path.join(APP_ROOT, "logs");
}

/**
 * Hard cap on one day-file. A component that goes into an error loop (e.g. a proxy polling a dead API) can no longer
 * grow a log without bound (Taiga Issue #322): past the cap the module writes one `log.truncated` marker and drops
 * further lines until the next day's file. SCOPE_LOG_MAX_FILE_BYTES overrides the default (tests).
 */
export const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;
function maxFileBytes(): number {
  const n = Number(process.env.SCOPE_LOG_MAX_FILE_BYTES);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_FILE_BYTES;
}

export const LEVELS = ["DEBUG", "INFO", "WARN", "ERROR", "CRITICAL"] as const;
export type Level = (typeof LEVELS)[number];

const LEVEL_ORDER: Record<Level, number> = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
  CRITICAL: 4,
};

function isLevel(value: string): value is Level {
  return (LEVELS as readonly string[]).includes(value);
}

// Secret-shaped keys — case-insensitive, redacted wherever they appear as an
// object key at any depth.
const SECRET_KEY_RE = /^(access_token|refresh_token|authorization|bearer|api[_-]?key|password|secret|cookie|client_secret)$/i;

// Secret-shaped values — redacted even under an innocuous key (e.g. a raw
// bearer token pasted into a free-text message).
const SECRET_VALUE_PATTERNS = [/\bBearer\s+[A-Za-z0-9._-]{10,}/gi, /\bya29\.[A-Za-z0-9._-]{10,}/gi, /\b1\/\/[A-Za-z0-9._-]{10,}/gi];

function redactString(value: string): string {
  let out = value;
  for (const re of SECRET_VALUE_PATTERNS) out = out.replace(re, "[REDACTED]");
  return out;
}

/**
 * Deep-redacts an arbitrary metadata/error value before it can ever reach
 * disk. Secret-shaped keys are fully replaced; string values elsewhere are
 * scanned for secret-shaped patterns (e.g. a stray bearer token). Never
 * mutates the input.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 6) return "[REDACTED:max-depth]";
  if (typeof value === "string") return redactString(value);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY_RE.test(k) ? "[REDACTED]" : redact(v, depth + 1);
  }
  return out;
}

export interface LoggingPolicy {
  level: Level;
  redactionEnabled: boolean;
  retentionDays: number;
}

// Mirrors the mandatory seeds Task #22 wrote into runtime_settings
// (log_level=info, log_redaction_enabled=true, log_retention_days=7) — used
// only when a row is missing, never as the primary source.
export const DEFAULT_POLICY: LoggingPolicy = {
  level: "INFO",
  redactionEnabled: true,
  retentionDays: 7,
};

const POLICY_KEYS = ["log_level", "log_redaction_enabled", "log_retention_days"] as const;

/**
 * Reads the logging policy from the `runtime_settings` table via the
 * canonical async `DbDriver` (ADR-0031/ADR-0032/ADR-0033) — never from a
 * constant in code. Falls back to DEFAULT_POLICY field-by-field for any key
 * missing or malformed, so a partially-seeded table degrades safely instead
 * of throwing.
 */
export async function readLoggingPolicy(db: DbDriver): Promise<LoggingPolicy> {
  const rows = await db.query<{ key: string; value: string }>(
    `SELECT key, value FROM runtime_settings WHERE key IN (${POLICY_KEYS.map(() => "?").join(",")})`,
    [...POLICY_KEYS],
  );
  return parseLoggingPolicy(rows);
}

/** The policy from runtime_settings rows, field-by-field falling back to DEFAULT_POLICY. Shared by the async reader and the API. */
export function parseLoggingPolicy(rows: { key: string; value: string }[]): LoggingPolicy {
  const map = new Map(rows.map((r) => [r.key, r.value]));

  const levelRaw = (map.get("log_level") ?? DEFAULT_POLICY.level).toUpperCase();
  const level = isLevel(levelRaw) ? levelRaw : DEFAULT_POLICY.level;

  const redactionRaw = map.get("log_redaction_enabled");
  const redactionEnabled = redactionRaw === undefined ? DEFAULT_POLICY.redactionEnabled : redactionRaw === "true";

  const retentionRaw = Number(map.get("log_retention_days") ?? DEFAULT_POLICY.retentionDays);
  const retentionDays = Number.isFinite(retentionRaw) && retentionRaw > 0 ? retentionRaw : DEFAULT_POLICY.retentionDays;

  return { level, redactionEnabled, retentionDays };
}

export const LOGGING_POLICY_KEYS: readonly string[] = POLICY_KEYS;

export function dayLogPath(logDir: string, component: string, date: Date = new Date()): string {
  const iso = systemDay(date); // YYYY-MM-DD, the operational calendar day on the server clock
  return path.join(logDir, `${component}-${iso}.jsonl`);
}

export interface WriteLogLineInput {
  /** Explicit directory override (the logger's own tests only); omitted = `resolveLogDir()`. */
  logDir?: string;
  component: string;
  runId: string;
  level: Level;
  step?: string;
  message?: string;
  metadata?: unknown;
  error?: unknown;
  ts?: string;
  date?: Date;
  policy?: LoggingPolicy;
  /** Canonical operational-event fields (see module header); all optional. */
  service?: string;
  event?: string;
  operationId?: string;
  jobId?: string;
  phase?: string;
  status?: "started" | "completed" | "failed" | "skipped" | "info";
  durationMs?: number;
  stream?: "stdout" | "stderr";
}

export interface LogLine {
  ts: string;
  level: Level;
  component: string;
  runId: string;
  step?: string;
  message: string;
  metadata: unknown;
  error?: unknown;
  service?: string;
  event?: string;
  operation_id?: string;
  job_id?: string;
  phase?: string;
  status?: string;
  duration_ms?: number;
  /** Raw process stream a captured line came from (`captureStream`). */
  stream?: "stdout" | "stderr";
}

/** The last `maxBytes` of a log file, starting on a whole line; an unreadable or missing file reads as empty. */
export function readLogFileTail(file: string, maxBytes: number): string {
  let fd: number | null = null;
  try {
    const size = fs.statSync(file).size;
    if (size <= 0) return "";
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.allocUnsafe(size - start);
    fd = fs.openSync(file, "r");
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    if (start === 0) return text;
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : "";
  } catch {
    return "";
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
  }
}

/**
 * Bounded read-only tail over the SAME structured JSONL files this module owns.
 * This is the one supported log-filesystem read path: callers name components and filter the returned redacted records in memory.
 * It never decides operational truth (ADR-0033); it is diagnostic evidence only.
 */
export function readStructuredLogTail(opts: {
  components: string[];
  days?: number;
  limit?: number;
  sinceMs?: number;
  maxBytesPerFile?: number;
  logDir?: string;
  now?: Date;
}): LogLine[] {
  const components = [...new Set(opts.components)].filter((c) => /^[a-z0-9][a-z0-9-]{0,79}$/i.test(c));
  const days = Math.max(1, Math.min(7, Math.trunc(opts.days ?? 2)));
  const limit = Math.max(1, Math.min(2000, Math.trunc(opts.limit ?? 500)));
  const maxBytes = Math.max(64 * 1024, Math.min(16 * 1024 * 1024, Math.trunc(opts.maxBytesPerFile ?? 4 * 1024 * 1024)));
  const logDir = opts.logDir ?? resolveLogDir();
  const today = systemDay(opts.now ?? new Date());
  const out: LogLine[] = [];
  for (let d = 0; d < days; d++) {
    const day = addCalendarDays(today, -d);
    if (!day) continue;
    for (const component of components) {
      const file = path.join(logDir, `${component}-${day}.jsonl`);
      if (!fs.existsSync(file)) continue;
      for (const line of readLogFileTail(file, maxBytes).split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as LogLine;
          if (!parsed || parsed.component !== component || typeof parsed.ts !== "string") continue;
          if (opts.sinceMs !== undefined && Date.parse(parsed.ts) < opts.sinceMs) continue;
          out.push(parsed);
        } catch { /* a partial/corrupt diagnostic line is skipped; logs never become operational state */ }
      }
    }
  }
  out.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return out.slice(0, limit);
}

/**
 * Appends one structured JSONL event line, applying the given (or default)
 * policy. `runId` is required on every line. Returns the line actually
 * written, or `null` if `level` is below the policy's configured level (the
 * event is filtered, not written). Redaction always runs regardless of
 * `policy.redactionEnabled` — see module header.
 */
export function writeLogLine(input: WriteLogLineInput): LogLine | null {
  const { component, runId, level, step, message, metadata, error, ts, date, policy = DEFAULT_POLICY } = input;
  const { service, event, operationId, jobId, phase, status, durationMs, stream } = input;
  const logDir = input.logDir ?? resolveLogDir();
  if (!runId) throw new Error("logger: runId is required on every line");
  if (!isLevel(level)) throw new Error(`logger: invalid level '${level}'`);
  if (LEVEL_ORDER[level] < LEVEL_ORDER[policy.level]) return null;

  const stamp = ts ?? systemTimestamp(date);
  const file = dayLogPath(logDir, component, date);
  fs.mkdirSync(logDir, { recursive: true });
  const line: LogLine = {
    ts: stamp,
    level,
    component,
    runId,
    step,
    ...(service !== undefined ? { service } : {}),
    ...(event !== undefined ? { event } : {}),
    ...(operationId !== undefined ? { operation_id: operationId } : {}),
    ...(jobId !== undefined ? { job_id: jobId } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(durationMs !== undefined ? { duration_ms: Math.round(durationMs) } : {}),
    ...(stream !== undefined ? { stream } : {}),
    message: redactString(message ?? ""), // free text can carry a secret too (e.g. an error message), not only metadata/error
    metadata: metadata ? redact(metadata) : {},
    ...(error ? { error: redact(error instanceof Error ? { message: error.message, name: error.name, stack: error.stack } : error) } : {}),
  };
  const text = `${JSON.stringify(line)}\n`;
  const size = fileSize(file);
  if (size + Buffer.byteLength(text) > maxFileBytes()) {
    if (!capped.has(file)) {
      capped.add(file);
      const marker: LogLine = { ts: systemTimestamp(), level: "WARN", component, runId, event: "log.truncated", status: "info", message: `day file reached ${maxFileBytes()} bytes; further lines are dropped until the next day`, metadata: {} };
      fs.appendFileSync(file, `${JSON.stringify(marker)}\n`);
    }
    return null;
  }
  fs.appendFileSync(file, text);
  return line;
}

const capped = new Set<string>();

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

const writeWarned = new Set<string>();

function describeLogError(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : err instanceof Error ? err.message : String(err);
}

/**
 * Best-effort `writeLogLine`: logging is observability, not the job, so an
 * unusable log directory (ENOTDIR, EACCES, disk full) never takes the caller
 * down (Taiga Issue #149, Story #131). Warns once per directory on stderr and
 * returns `null`. `mirror` (default true unless SCOPE_LOG_STDOUT=0) also
 * prints the written line to stdout (below WARN) or stderr (WARN and above).
 */
export function writeLogLineSafe(input: WriteLogLineInput, opts: { mirror?: boolean } = {}): LogLine | null {
  let line: LogLine | null;
  try {
    line = writeLogLine(input);
  } catch (err) {
    if (err instanceof Error && /^logger: (runId is required|invalid level)/.test(err.message)) throw err; // programmer error, not a sink failure
    const dir = input.logDir ?? resolveLogDir();
    if (!writeWarned.has(dir)) {
      writeWarned.add(dir);
      console.error(`[logger] cannot write structured logs to ${dir} (${describeLogError(err)}); the run continues without them`);
    }
    return null;
  }
  const mirror = opts.mirror ?? process.env.SCOPE_LOG_STDOUT !== "0";
  if (line && mirror) {
    const text = JSON.stringify(line);
    if (LEVEL_ORDER[line.level] >= LEVEL_ORDER.WARN) console.error(text);
    else console.log(text);
  }
  return line;
}

/**
 * Deletes any `<component>-YYYY-MM-DD.jsonl` file older than
 * `retentionDays`, measured by the date encoded in its filename (not
 * mtime). Safe no-op if the directory doesn't exist yet.
 */
export function pruneLogsByRetention(logDir: string, component: string, retentionDays: number, now: Date = new Date()): { deleted: string[] } {
  let entries: string[];
  try {
    entries = fs.readdirSync(logDir);
  } catch {
    return { deleted: [] };
  }
  const pattern = new RegExp(`^${component}-(\\d{4}-\\d{2}-\\d{2})\\.jsonl$`);
  // Whole operational days: a file is kept while its ET day is within `retentionDays` ET days of today's ET day.
  const cutoffDay = systemDay(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const deleted: string[] = [];
  for (const name of entries) {
    const m = pattern.exec(name);
    if (!m) continue;
    if (m[1] < cutoffDay) {
      try {
        fs.unlinkSync(path.join(logDir, name));
        deleted.push(name);
      } catch {
        // best-effort; a locked/already-gone file is not fatal
      }
    }
  }
  return { deleted };
}

/** Lists a component's day-files in a log directory, most recent first. */
export function listLogFiles(logDir: string, component: string): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(logDir);
  } catch {
    return [];
  }
  const pattern = new RegExp(`^${component}-\\d{4}-\\d{2}-\\d{2}\\.jsonl$`);
  return entries.filter((n) => pattern.test(n)).sort().reverse();
}

export interface LoggerDefaults {
  component: string;
  service?: string;
  jobId?: string;
  /** Mirror each written line to stdout/stderr (default: on unless SCOPE_LOG_STDOUT=0). */
  mirror?: boolean;
}

export type LoggerInput = Omit<WriteLogLineInput, "logDir" | "component"> & { component?: never };

export interface Logger {
  readonly component: string;
  /** Best-effort write (`writeLogLineSafe`): never throws on a sink failure. */
  write(input: LoggerInput): LogLine | null;
  /** Applies the retention policy to this component's day files. */
  prune(retentionDays: number, now?: Date): { deleted: string[] };
  /** This component's day files, most recent first. */
  list(): string[];
}

/**
 * The composition point every component uses: it supplies context (component, service, job), this module decides
 * where the line goes, in what format, with which redaction, rotation and retention. No inheritance involved.
 */
export function createLogger(defaults: LoggerDefaults): Logger {
  const { component, service, jobId, mirror } = defaults;
  return {
    component,
    write: (input) => writeLogLineSafe({ component, ...(service !== undefined ? { service } : {}), ...(jobId !== undefined ? { jobId } : {}), ...input }, mirror === undefined ? {} : { mirror }),
    prune: (retentionDays, now) => pruneLogsByRetention(resolveLogDir(), component, retentionDays, now),
    list: () => listLogFiles(resolveLogDir(), component),
  };
}

/**
 * Persists a child process's raw stdout/stderr as JSONL: every line becomes one canonical record with `stream`,
 * through the same writer, redaction, rotation and size cap as every other log. Replaces systemd's
 * `StandardOutput=append:*.log` captures (Taiga Issue #322/#324). Returns a function to flush the trailing partial lines.
 */
export function captureStream(logger: Logger, runId: string, readable: NodeJS.ReadableStream, stream: "stdout" | "stderr"): () => void {
  let buffer = "";
  const emit = (text: string) => {
    if (text.trim().length === 0) return;
    logger.write({ runId, level: stream === "stderr" ? "WARN" : "INFO", stream, event: "process.output", status: "info", message: text });
  };
  readable.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const l of lines) emit(l);
  });
  return () => {
    emit(buffer);
    buffer = "";
  };
}

export interface LogFileInfo { name: string; component: string; day: string; bytes: number; modified: string }

/** Every component day-file in a log directory, newest day first. */
export function listAllLogFiles(logDir: string): LogFileInfo[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(logDir);
  } catch {
    return [];
  }
  return entries.flatMap((name) => {
    const match = /^([a-z0-9][a-z0-9-]{0,79})-(\d{4}-\d{2}-\d{2})\.jsonl$/i.exec(name);
    if (!match) return [];
    try {
      const stat = fs.statSync(path.join(logDir, name));
      return [{ name, component: match[1]!, day: match[2]!, bytes: stat.size, modified: stat.mtime.toISOString() }];
    } catch {
      return [];
    }
  }).sort((a, b) => b.day.localeCompare(a.day) || a.component.localeCompare(b.component));
}
