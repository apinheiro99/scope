// Client for the database maintenance API (Taiga SCOPE Stories #284-#287):
// status, backup catalog, manual backup, settings, restore. Same-origin through
// the dashboard's own proxy, like observability.ts. The UI never invents a
// state: every label below is derived from what the backend reported.
import { OBSERVABILITY_API_URL, type ObservabilityResult } from "./observability.ts";

export type OperationKind = "backup" | "restore";
export type OperationPhase =
  | "blocking-new-work"
  | "waiting-for-workers"
  | "stopping-workers"
  | "creating-backup"
  | "replacing-database"
  | "verifying"
  | "resuming"
  | "completed"
  | "failed";

export interface WorkerState {
  job: string;
  label: string;
  enabled: boolean;
  state: "running" | "paused" | "disabled" | "resumed";
}

export interface MaintenanceOperation {
  id: string;
  kind: OperationKind;
  origin: "manual" | "scheduled" | "seed" | "rescue";
  phase: OperationPhase;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  workers: WorkerState[];
  backupName: string | null;
  progress: { done: number; total: number; unit: string } | null;
  error: string | null;
  warnings: string[];
  pruned: string[];
  rescueBackup: string | null;
}

export interface ScheduleRecord {
  scheduledFor: string;
  status: "running" | "completed" | "failed";
  attempts: number;
  lastAttemptAt: string;
  backupName: string | null;
  error: string | null;
}

export interface BackupSchedule {
  autoEnabled: boolean;
  dailyTime: string;
  retentionDays: number;
  nextRunAt: string | null;
  today: ScheduleRecord | null;
  repairedKeys: string[];
}

export interface MaintenanceStatus {
  backupDir: string;
  fence: { active: boolean; stale: boolean };
  operation: MaintenanceOperation | null;
  schedule: BackupSchedule;
}

export interface BackupCatalogEntry {
  name: string;
  verification: "ok" | "no-manifest" | "unreadable-manifest" | "missing-artifact" | "size-mismatch" | "hash-mismatch";
  valid: boolean;
  manifest: { createdAtUtc: string; origin: string; protected: boolean; sizeBytes: number; tableCount: number } | null;
}

const TIMEOUT_MS = 8000;

async function call<T>(method: string, pathname: string, body?: unknown): Promise<ObservabilityResult<T>> {
  let res: Response;
  try {
    res = await fetch(`${OBSERVABILITY_API_URL}${pathname}`, {
      method,
      cache: "no-store",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { state: "unreachable", reason: err instanceof Error ? err.message : "network error" };
  }
  let parsed: { status?: string; reason?: string; data?: T };
  try {
    parsed = await res.json();
  } catch {
    return { state: "error", reason: `HTTP ${res.status}` };
  }
  if (!res.ok || parsed.status !== "ok") return { state: "error", reason: parsed.reason || `HTTP ${res.status}` };
  return { state: "ok", data: parsed.data as T };
}

export interface SystemSettings {
  logging: { level: string; retentionDays: number; redactionEnabled: boolean };
  onboardingObservability: OnboardingObservabilitySettings;
}
/** Task #732's block, served by the same GET/PATCH /system/settings (no second endpoint). */
export interface OnboardingAlertThresholds {
  executionStarvationMinutes: number;
  coverageGapIntervals: number;
  queueDepthWarning: number | null;
  lowSlotUtilization: { thresholdPercent: number; durationMinutes: number } | null;
  successRatioWarning: number | null;
}
export interface OnboardingObservabilitySettings {
  aggregationIntervalMinutes: number;
  retention: { detailedDays: number; hourlyDays: number; laneProviderDays: number };
  /** Task #737: alert thresholds. null = disabled (never zero). */
  alerts: OnboardingAlertThresholds;
}
export const fetchSystemSettings = () => call<SystemSettings>("GET", "/system/settings");
/** Autosave transport: the whole block as typed by the user; the server validates it and answers with the full effective block. */
export const saveOnboardingObservability = (block: unknown) =>
  call<SystemSettings>("PATCH", "/system/settings", { onboardingObservability: block });
export const saveLogRetentionDays = (retentionDays: number) =>
  call<SystemSettings>("PATCH", "/system/settings", { logging: { retentionDays } });

/** The retrieval retry policy (Story #495): the same values the worker reads from runtime_settings. */
export interface RetrievalRetrySettings {
  backoffMinutes: number[];
  maxIntervalMinutes: number;
  maxAttempts: number;
  horizonHours: number;
  batchSize: number;
  httpTimeoutMs: number;
  browserTimeoutMs: number;
  browserHydrationMs: number;
  mismatchAction: "keep" | "delete";
  expiredDeleteGraceDays: number;
  staleMaxAgeDays: number;
}
/** Pipeline operational views of the retrieval retry queue (Story #495, Task #500): counters and rows come from the API. */
export type RetrievalView = "rate_limited" | "unverifiable" | "mismatch" | "expired";
export interface RetrievalSummary {
  counters: Record<RetrievalView, number> & { retryExhausted: number };
  due: number;
  nextRetryAt: string | null;
  expiredRecheck: { candidates: number; due: number; nextRecheckAt: string | null; intervalHours: number | null };
  revalidation: { eligible: number; due: number; nextCheckAt: string | null; intervalHours: number | null };
  mismatchAction: "keep" | "delete";
}
export interface RetrievalItem {
  postingId: number;
  company: string;
  title: string;
  url: string | null;
  provider: string;
  status: "pending" | "unverifiable" | "mismatch" | "expired";
  failureClass: string;
  reason: string | null;
  httpStatus: number | null;
  attemptCount: number;
  retryCycle: number;
  retryExhausted: boolean;
  firstAttemptAt: string;
  lastAttemptAt: string | null;
  nextRetryAt: string | null;
  postingState: string;
  deletable: boolean;
  /** Expired view only: 0-100 certainty that the posting is really expired and what it rests on. */
  certainty: number | null;
  certaintyBasis: string | null;
  /** Expired view only (Task #664): next background recheck while certainty is below the auto-delete bar, the last one, and how many ran. */
  recheckNextAt: string | null;
  recheckLastAt: string | null;
  recheckCount: number;
}
export const sendRetrievalToOnboarding = (postingIds: number[]) =>
  call<{ sent: number[]; refused: { postingId: number; reason: string }[] }>("POST", "/retrieval-retry/send-to-onboarding", { postingIds });
export const fetchRetrievalSummary = () => call<RetrievalSummary>("GET", "/retrieval-retry/summary");
export const fetchRetrievalItems = (view: RetrievalView) =>
  call<{ view: RetrievalView; items: RetrievalItem[]; total: number }>("GET", `/retrieval-retry/items?view=${view}&limit=500`);
export const retryRetrievalNow = (postingIds: number[]) =>
  call<{ requeued: number[]; skipped: number[] }>("POST", "/retrieval-retry/retry-now", { postingIds });
export const deleteRetrievalPostings = (postingIds: number[]) =>
  call<{ deleted: number[]; refused: { postingId: number; reason: string }[] }>("POST", "/retrieval-retry/delete", { postingIds, confirmCount: postingIds.length });

export const fetchRetrievalRetrySettings = () => call<{ settings: RetrievalRetrySettings }>("GET", "/retrieval-retry/settings");
export const saveRetrievalRetrySettings = (patch: Partial<RetrievalRetrySettings>) =>
  call<{ settings: RetrievalRetrySettings }>("PATCH", "/retrieval-retry/settings", patch);
export type OnboardingWorkerClass = "execution" | "discovery" | "heavy" | "retry";
export type OnboardingWorkerMaximaSettings = { maxima: Record<OnboardingWorkerClass, number>; min: number; max: number; defaults: Record<OnboardingWorkerClass, number>; appliesOn?: string };
export const fetchOnboardingWorkerMaxima = () => call<OnboardingWorkerMaximaSettings>("GET", "/onboarding/pool/settings");
export const saveOnboardingWorkerMaxima = (maxima: Record<OnboardingWorkerClass, number>) => call<OnboardingWorkerMaximaSettings>("PATCH", "/onboarding/pool/settings", maxima);
export const fetchMaintenance = () => call<MaintenanceStatus>("GET", "/maintenance");
export const fetchBackupCatalog = () => call<{ backupDir: string; backups: BackupCatalogEntry[] }>("GET", "/maintenance/backups");
export const startManualBackup = () => call<{ operation: MaintenanceOperation | null }>("POST", "/maintenance/backups", {});
export const saveBackupSettings = (body: { autoEnabled?: boolean; dailyTime?: string; retentionDays?: number }) =>
  call<{ schedule: BackupSchedule }>("PATCH", "/maintenance/settings", body);
export const startRestore = (name: string) =>
  call<{ operation: MaintenanceOperation | null }>("POST", "/maintenance/restore", { name, confirmName: name, acknowledgeDataLoss: true });
export const recoverRestore = () => call<{ recovered: boolean; action: string; details: string[] }>("POST", "/maintenance/recover", {});

/** An operation that has not reached a terminal phase. */
export function isActive(op: MaintenanceOperation | null | undefined): boolean {
  return !!op && op.phase !== "completed" && op.phase !== "failed";
}

/** Stage wording, as the plan names the stages; the backup that a restore takes first is called a rescue backup. */
export function phaseLabel(op: Pick<MaintenanceOperation, "kind" | "phase">): string {
  switch (op.phase) {
    case "blocking-new-work": return "Blocking new work";
    case "waiting-for-workers": return "Waiting for workers";
    case "stopping-workers": return "Stopping workers";
    case "creating-backup": return op.kind === "restore" ? "Creating rescue backup" : "Creating backup";
    case "replacing-database": return "Replacing database";
    case "verifying": return op.kind === "restore" ? "Verifying restored database" : "Verifying";
    case "resuming": return "Resuming";
    case "completed": return "Completed";
    case "failed": return "Failed";
  }
}

export function workerStateLabel(w: WorkerState): string {
  switch (w.state) {
    case "running": return "Still running";
    case "paused": return "Paused for maintenance";
    case "disabled": return "Disabled (stays disabled)";
    case "resumed": return "Resumed";
  }
}

export function progressText(p: MaintenanceOperation["progress"]): string | null {
  return p && p.total > 0 ? `${p.done} / ${p.total} ${p.unit}` : null;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function verificationLabel(e: Pick<BackupCatalogEntry, "verification" | "valid">): string {
  if (e.valid) return "Verified";
  switch (e.verification) {
    case "no-manifest": return "Not usable: no manifest";
    case "unreadable-manifest": return "Not usable: unreadable manifest";
    case "missing-artifact": return "Not usable: file missing";
    case "size-mismatch": return "Not usable: size differs from manifest";
    case "hash-mismatch": return "Not usable: checksum differs";
    default: return "Not usable";
  }
}
