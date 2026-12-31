// src/lib/screen-views.ts — Story #880 / Task #881: the view model of each operational screen, as the backend snapshot
// (src/observability-api/screens/index.ts) composes it. The web cannot import src/, so these types mirror the builders.
import type { BlockingAlert } from "./blocking-alerts.ts";
import type { Section } from "./screen-snapshot.ts";
import type { NextAction, SchedulersData } from "./dashboard-status.ts";
import type { HealthIssue, MonitoredSystem, SystemsOverview } from "./health-issues.ts";

export type DashboardView = {
  schedulers: Section<SchedulersData>;
  rankRuns: Section<unknown>;
  systems: MonitoredSystem[];
  overview: SystemsOverview;
  nextAction: NextAction;
  summary: { awaitingDecision: number; appliedPipeline: number; followUpsDue: number | null; freshMatches: number | null };
};

export type HealthView = {
  schedulers: Section<SchedulersData>;
  rankRuns: Section<unknown>;
  issues: HealthIssue[];
  systems: MonitoredSystem[];
  overview: SystemsOverview;
  pipelineComponents: Section<unknown>;
};

export type ShellView = { healthBadge: { count: number; color: "red" | "amber" } | null; alerts: BlockingAlert[]; /** The selected AI tool. */ agent: string };

export type OnboardingView = {
  workers: import("./observability.ts").OnboardingWorkersView;
  execution: import("./observability.ts").OnboardingQueuePage;
  discovery: import("./observability.ts").OnboardingQueuePage;
  heavy: import("./observability.ts").OnboardingQueuePage;
  retry: import("./observability.ts").OnboardingQueuePage;
  diagnostics: Record<import("./observability.ts").OnboardingWorkerClass, { reason: "no_runnable_work" | "running" | "dispatching" | "module_stopped" | "supervisor_not_running" | "waiting_next_pass"; runnable: number; active: number; dispatching: number; free: number; nonRunnable: { inFlight: number; providerRateLimit: number; timed: number; blocked: number; other: number } }>;
  laneCatalog: import("./observability.ts").LaneCatalogPage;
};

export type ObservabilityScreenView = {
  overview: import("./operations-overview.ts").OperationsOverview;
  /** Days of run history kept: "no success" can only mean "none within this many days". */
  retentionDays: number;
  schedulers: Section<SchedulersData>;
  runtime: import("./runtime-control-view.ts").RcModel;
};

export type PipelineScreenView = {
  retrieval: import("./maintenance.ts").RetrievalSummary;
  items: { view: import("./maintenance.ts").RetrievalView; items: import("./maintenance.ts").RetrievalItem[] } | null;
  /** Inbox count and tracker rows, composed by the backend with the rest of the screen (no separate page re-render). */
  inboxPending: number;
  inboxStatus: import("./inbox-source.ts").InboxState;
  applications: import("./scope.ts").Application[];
  /** The active resume behind the match percentages, and the matching progress. */
  resumes: import("./resumes.ts").ResumesView;
};

export type ConfigScreenView = {
  maintenance: import("./maintenance.ts").MaintenanceStatus;
  catalog: { backupDir: string; backups: import("./maintenance.ts").BackupCatalogEntry[] };
  /** no_data while the database is fenced (a restore reports its progress through `maintenance`). */
  operational: Section<{ schedulers: Section<SchedulersData> }>;
};

export type LogEntry = { ts: string; level: string; component: string; event: string; runId: string; message: string; details: Record<string, unknown> };
export type LogFile = { name: string; component: string; day: string; bytes: number; modified: string };
export type LogsScreenView = {
  entries: LogEntry[];
  /** Events in the window that pass the filters; `entries` shows the newest of them. */
  matched: number;
  /** They describe the whole window, not the filtered rows. */
  counters: { total: number; warnings: number; errors: number };
  truncated: boolean;
  from: string | null;
  to: string | null;
  components: string[];
  files: LogFile[];
};
export type RawLogView = { name: string; bytes: number; partial: boolean; text: string };
