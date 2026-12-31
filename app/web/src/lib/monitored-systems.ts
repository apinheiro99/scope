// GENERATED MIRROR of src/lib/operational/monitored-systems.ts — do not edit here; the backend owns this rule (npm: node scripts/sync-operational-mirror.ts).
// The ONE registry of monitored systems (ADR-0039 follow-up). Every surface -
// Health, Config, Dashboard (hero cards, Automation status, headline) - gets
// its system names, ids and descriptions from here, and its status from
// buildMonitoredSystems() (lib/health-issues.ts), which reads this list. Rename
// or add a system in this file and it changes everywhere; no page keeps its
// own list or label map.
// The scheduler job keys, as persisted in scheduler_jobs.job_key. This is the
// web mirror of the backend registry (app/src/lib/pipeline-registry.ts); the
// app/tests/pipeline-registry.test.ts suite fails if the two ever differ.
export const SCHEDULER_NAMES = ["gmail-intake", "scan", "rank", "discovery"] as const;
export type SchedulerName = (typeof SCHEDULER_NAMES)[number];

export type MonitoredSystemDef = {
  /** Stable id, also the /health?issue= anchor. */
  id: string;
  /** scheduler_jobs job key; null = observed-only system with no scheduler row. */
  schedulerName: SchedulerName | null;
  label: string;
  /** Extra text the Config card appends to the log file name (e.g. a heartbeat note). */
  logNote?: string;
  provider?: string;
  description: string;
};

export const MONITORED_SYSTEM_DEFS: readonly MonitoredSystemDef[] = [
  { id: "email-intake", schedulerName: "gmail-intake", label: "Email intake", provider: "Gmail", description: "Reads email replies into pipeline." },
  { id: "discovery", schedulerName: "discovery", label: "ATS Source Discovery", description: "Finds and proposes ATS sources from posting signals." },
  { id: "rank", schedulerName: "rank", label: "Opportunity Ranking", description: "Scores canonical postings." },
  { id: "scan", schedulerName: "scan", label: "ATS Source Scan", description: "Scans the known ATS sources." },
  { id: "database", schedulerName: null, label: "Database update", description: "Latest observed database write." },
] as const;

export function systemDefById(id: string): MonitoredSystemDef {
  const def = MONITORED_SYSTEM_DEFS.find((d) => d.id === id);
  if (!def) throw new Error(`unknown monitored system id '${id}'`);
  return def;
}

export function systemDefByScheduler(name: SchedulerName): MonitoredSystemDef {
  const def = MONITORED_SYSTEM_DEFS.find((d) => d.schedulerName === name);
  if (!def) throw new Error(`no monitored system registered for scheduler '${name}'`);
  return def;
}

/** The logger component of a job's scheduler (src/lib/pipeline-registry.ts `component`): its log is logs/<component>-YYYY-MM-DD.jsonl. */
export function schedulerLogComponent(name: SchedulerName): string {
  return `${name}-scheduler`;
}

/** The day-file name pattern of a job's scheduler log, for display; the Health log viewer reads it as a structured component. */
export function schedulerLogFile(name: SchedulerName): string {
  return `${schedulerLogComponent(name)}-YYYY-MM-DD.jsonl`;
}

/** What the Config card shows as the "last run" source for a job. */
export function schedulerLastRunSource(name: SchedulerName): string {
  return `${schedulerLogFile(name)}${systemDefByScheduler(name).logNote ?? ""}`;
}

/** The display label for a scheduler job, from the registry. */
export function schedulerLabel(name: SchedulerName): string {
  return systemDefByScheduler(name).label;
}
