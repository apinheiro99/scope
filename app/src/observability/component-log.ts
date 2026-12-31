// component-log.ts — every read of the structured logs that leaves the process (one component's latest day, the merged
// feed, a raw file), with secret-shaped content redacted.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ActionError } from "../lib/action-error.ts";
import { LEVELS, listAllLogFiles, readLogFileTail, readStructuredLogTail, redact, resolveLogDir, type Level } from "../logger.ts";
import { systemDay } from "../system-time.ts";
import { SCHEDULER_NAMES, schedulerLogComponent } from "../lib/operational/monitored-systems.ts";

export const LOG_COMPONENTS: readonly string[] = [
  "email-intake",
  "onboarding-orchestrator",
  "onboarding-trace",
  ...SCHEDULER_NAMES.map(schedulerLogComponent),
];
const MAX_LINES = 200;
/** `password=…` and the like inside free text; logger.redact already covers secret keys and bearer tokens. */
const ASSIGNED_SECRET = /("?(?:access_token|refresh_token|api[_-]?key|password|secret|authorization|bearer|cookie|client_secret)"?\s*[:=]\s*)"?[A-Za-z0-9._-]{6,}"?/gi;

const scrub = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(redact(value) ?? null), (_key, v) => (typeof v === "string" ? v.replace(ASSIGNED_SECRET, "$1[REDACTED]") : v));

function parseLine(line: string): Record<string, unknown>[] {
  try {
    return [JSON.parse(line) as Record<string, unknown>];
  } catch {
    return [];
  }
}

export function readComponentLog(component: string, runId?: string) {
  if (!LOG_COMPONENTS.includes(component)) {
    throw new ActionError(400, `unknown component '${component}' — only whitelisted components are readable`);
  }
  const dir = resolveLogDir();
  const dayFile = new RegExp(`^${component}-\\d{4}-\\d{2}-\\d{2}\\.jsonl$`);
  let files: string[];
  try {
    files = readdirSync(dir).filter((name) => dayFile.test(name)).sort().reverse();
  } catch {
    files = [];
  }
  if (files.length === 0) throw new ActionError(404, `no structured logs found for component '${component}' yet`);
  const today = systemDay(); // log day files are named by the operational day in the configured timezone
  const name = files.find((f) => f.includes(today)) ?? files[0];
  const all = readFileSync(path.join(dir, name), "utf8").split("\n").flatMap(parseLine);
  const matching = runId ? all.filter((e) => e.runId === runId) : all;
  const entries = matching.slice(-MAX_LINES).map((e) => ({
    ts: e.ts,
    level: e.level,
    component: e.component,
    runId: e.runId,
    step: e.step ?? e.event ?? e.stream,
    event: e.event,
    stream: e.stream,
    message: scrub(e.message),
    metadata: e.metadata ? scrub(e.metadata) : {},
    ...(e.error ? { error: scrub(e.error) } : {}),
  }));
  const failedLineIndex = entries.reduce((last, e, i) => (e.level === "ERROR" || e.level === "CRITICAL" ? i : last), -1);
  return { name, path: `logs/${name}`, structured: true, entries, failedLineIndex, totalLines: matching.length };
}

/** Events one feed reads; its counters describe exactly this window. */
const FEED_WINDOW = 2000;
const FEED_DAYS = 3;
const RAW_TAIL_BYTES = 256 * 1024;

export interface LogFeedQuery { days?: number; component?: string; level?: string; search?: string; shown?: number }

export function readLogFeed(query: LogFeedQuery) {
  const files = listAllLogFiles(resolveLogDir());
  const components = [...new Set(files.map((f) => f.component))].sort();
  const window = readStructuredLogTail({ components: query.component ? [query.component] : components, days: query.days ?? FEED_DAYS, limit: FEED_WINDOW }).map((e) => ({
    ts: e.ts,
    level: e.level,
    component: e.component,
    event: String(e.event ?? e.step ?? e.stream ?? ""),
    runId: e.runId,
    message: String(scrub(e.message)),
    details: scrub({ ...(e.metadata && typeof e.metadata === "object" ? e.metadata : {}), ...(e.error ? { error: e.error } : {}) }) as Record<string, unknown>,
  }));
  const level = (LEVELS as readonly string[]).includes(query.level ?? "") ? (query.level as Level) : null;
  const needle = query.search?.trim().toLowerCase();
  const matching = window.filter((e) => (!level || e.level === level) && (!needle || JSON.stringify(e).toLowerCase().includes(needle)));
  return {
    entries: matching.slice(0, query.shown ?? 200),
    matched: matching.length,
    counters: {
      total: window.length,
      warnings: window.filter((e) => e.level === "WARN").length,
      errors: window.filter((e) => e.level === "ERROR" || e.level === "CRITICAL").length,
    },
    truncated: window.length === FEED_WINDOW,
    from: window.at(-1)?.ts ?? null,
    to: window[0]?.ts ?? null,
    components,
    files,
  };
}

/** The end of one LISTED log file, line by line as written. The name is matched against the listing, never joined blindly. */
export function readRawLog(name: string) {
  const dir = resolveLogDir();
  const file = listAllLogFiles(dir).find((f) => f.name === name);
  if (!file) throw new ActionError(404, "no such log file");
  const text = readLogFileTail(path.join(dir, file.name), RAW_TAIL_BYTES)
    .split("\n")
    .map((line) => {
      const [parsed] = parseLine(line);
      return parsed ? JSON.stringify(scrub(parsed)) : String(scrub(line));
    })
    .join("\n");
  return { name: file.name, bytes: file.bytes, partial: file.bytes > RAW_TAIL_BYTES, text };
}
