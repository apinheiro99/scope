// Client for the Minimal Runtime Observability API (Story #235).
// Story #242 (Task #244) — the dashboard never invents a "healthy" status:
// every call resolves to one of the four states below, mirroring the API's
// own ok / no_data / error vocabulary plus a network-level failure case.

// Same-origin, relative path — this app's own Next.js server proxies it to
// the actual Observability API (see rewrites() in next.config.mts). This
// means the browser only ever needs to reach this app's own port; it never
// has to be able to reach a second port (4310) directly, which mattered in
// practice — a container/remote-dev setup commonly forwards only the app's
// own port to the viewer's machine, not arbitrary internal ports.
import type { SchedulerName } from "./monitored-systems.ts";

export const OBSERVABILITY_API_URL = process.env.NEXT_PUBLIC_OBSERVABILITY_API_URL || "/api/observability";

export type { ObservabilityResult } from "./observability-result.ts";
import type { ObservabilityResult } from "./observability-result.ts";

// A hung connection (port filtered/dropped rather than actively refused —
// exactly what happens when the browser targets a host with nothing bound
// on that port) must still resolve to "unreachable" in bounded time instead
// of leaving the panel on "Loading…" forever.
const FETCH_TIMEOUT_MS = 8000;
const SNAPSHOT_TIMEOUT_MS = 45_000;

export async function fetchObservability<T>(pathname: string, timeoutMs: number = FETCH_TIMEOUT_MS): Promise<ObservabilityResult<T>> {
  let res: Response;
  try {
    res = await fetch(`${OBSERVABILITY_API_URL}${pathname}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return {
      state: "unreachable",
      reason: timedOut ? `timed out after ${timeoutMs / 1000}s` : err instanceof Error ? err.message : "network error",
    };
  }

  if (!res.ok) {
    return { state: "error", reason: `HTTP ${res.status}` };
  }

  let body: { status?: string; data?: T; reason?: string };
  try {
    body = await res.json();
  } catch {
    return { state: "error", reason: "invalid JSON response" };
  }

  if (body.status === "ok") return { state: "ok", data: body.data as T };
  if (body.status === "no_data") return { state: "no_data", reason: body.reason || "no data" };
  if (body.status === "error") return { state: "error", reason: body.reason || "unknown error" };
  return { state: "error", reason: "unrecognized response shape" };
}

export type HealthData = { uptimeSeconds: number };
export type MetaData = { name: string; version: string; now: string };
export type SchedulerData = Record<string, unknown>;
export type SourceData = Record<string, unknown>;
export type RankRunData = Record<string, unknown>;

export function fetchHealth() {
  return fetchObservability<HealthData>("/health");
}
export function fetchMeta() {
  return fetchObservability<MetaData>("/meta");
}
export function fetchSchedulers() {
  return fetchObservability<SchedulerData[]>("/schedulers");
}
export function fetchSources() {
  return fetchObservability<SourceData[]>("/sources");
}

// Global Runtime Control (Task #765): the two actions that invoke the validated controller (#762).
export type RuntimeControlActionResult = { state: "ok"; created?: boolean } | { state: "error"; reason: string };
export async function postRuntimeControl(action: "stop" | "start"): Promise<RuntimeControlActionResult> {
  let res: Response;
  try {
    res = await fetch(`${OBSERVABILITY_API_URL}/runtime-control/${action}`, { method: "POST", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    return { state: "error", reason: err instanceof Error ? err.message : "network error" };
  }
  let parsed: { status?: string; reason?: string; data?: { created?: boolean } };
  try { parsed = await res.json(); } catch { return { state: "error", reason: "invalid JSON response" }; }
  if (!res.ok || parsed.status !== "ok") return { state: "error", reason: parsed.reason || `HTTP ${res.status}` };
  return { state: "ok", created: parsed.data?.created };
}
// Operational view of the eight canonical pipeline components (Story #198).
export type PipelineComponentView = {
  id: string;
  name: string;
  kind: "job" | "stage" | "store";
  schedulerKey: SchedulerName | null;
  enabled: boolean | null;
  status: "ok" | "attention" | "error" | "unknown" | "idle";
  reason: string;
  lastActivityAt: string | null;
  metrics: { key: string; label: string; value: number | string | null }[];
  problems: string[];
  fix?: { id: "disable-dead-sources"; label: string };
};
export type PipelineInfrastructureView = {
  id: "scheduler-heartbeat";
  name: string;
  status: PipelineComponentView["status"];
  reason: string;
  lastActivityAt: string | null;
  jobs: { key: string; enabled: boolean; lastActivityAt: string | null }[];
};
export type PipelineComponentsData = { generatedAt: string; components: PipelineComponentView[]; infrastructure: PipelineInfrastructureView[] };
export function fetchPipelineComponents() {
  return fetchObservability<PipelineComponentsData>("/pipeline/components");
}
export function fetchRankRuns() {
  return fetchObservability<RankRunData[]>("/rank-runs");
}

// Write path for Config's schedule editor (Story "Make operational
// schedules configurable and reflected in Dashboard", Taiga #349). Mirrors
// the server's SchedulerPatchBody shape in
// src/observability-api/routes/schedulers.ts.
export type SchedulerPatchBody = {
  enabled?: boolean;
  mode?: "daily" | "interval";
  dailyTime?: string;
  windowStart?: string;
  windowEnd?: string;
  cadenceMinutes?: number;
};

export type SchedulerPatchResult =
  | { state: "ok"; appliesOn: string }
  | { state: "error"; reason: string };

export async function patchScheduler(name: string, body: SchedulerPatchBody): Promise<SchedulerPatchResult> {
  let res: Response;
  try {
    res = await fetch(`${OBSERVABILITY_API_URL}/schedulers/${encodeURIComponent(name)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    return { state: "error", reason: err instanceof Error ? err.message : "network error" };
  }
  let parsed: { status?: string; reason?: string; data?: { appliesOn?: string } };
  try {
    parsed = await res.json();
  } catch {
    return { state: "error", reason: "invalid JSON response" };
  }
  if (!res.ok || parsed.status !== "ok") {
    return { state: "error", reason: parsed.reason || `HTTP ${res.status}` };
  }
  return { state: "ok", appliesOn: parsed.data?.appliesOn || "next scheduler tick" };
}

export type GmailOAuthStart = { authorizationUrl: string; expiresInSeconds: number };

/** Begins the Gmail OAuth renewal (Story #43). Same-origin through the dashboard's own proxy; the caller navigates the browser to `authorizationUrl`. */
export async function startGmailOAuth(): Promise<ObservabilityResult<GmailOAuthStart>> {
  try {
    const res = await fetch(`${OBSERVABILITY_API_URL}/integrations/gmail/oauth/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as { status?: string; data?: GmailOAuthStart; reason?: string } | null;
    if (res.ok && body?.status === "ok" && body.data) return { state: "ok", data: body.data };
    return { state: "error", reason: body?.reason ?? `HTTP ${res.status}` };
  } catch (err) {
    return { state: "unreachable", reason: err instanceof Error ? err.message : "network error" };
  }
}

export type GmailOAuthCompleteOutcome = { ok: boolean; stored: boolean; verified: boolean; reason?: string; failureClass?: string; detail?: string };

/** Sends the address the user pasted; the server parses and validates it. Returns null when the API itself could not be reached. */
export async function completeGmailOAuth(address: string): Promise<GmailOAuthCompleteOutcome | null> {
  try {
    const res = await fetch(`${OBSERVABILITY_API_URL}/integrations/gmail/oauth/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address }),
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => null)) as { status?: string; data?: GmailOAuthCompleteOutcome } | null;
    return res.ok && body?.status === "ok" && body.data ? body.data : null;
  } catch {
    return null;
  }
}

export type ReevaluationCaseView = {
  id: number; postingId: number; provider: string; board: string | null; condition: string; status: "queued" | "running" | "done";
  outcome: string | null; requestedBy: string; createdAt: string; finishedAt: string | null;
};
export type OnboardingPoolView = {
  asOf: string; claimTtlSeconds: number;
  maxima: Record<OnboardingWorkerClass, number>; classes: Record<OnboardingWorkerClass, WorkerClassCapacityView>;
  supervisor: { lastPassAt: string | null; state: string | null; lastError: string | null; alive: boolean };
  active: { provider: string; workerId: string; workerClass: OnboardingWorkerClass; claimedAt: string; expiresAt: string; runId: number | null; phase: string | null; lane: string | null; postingId: number | null }[];
  maintenance: { lane: string; workerClass: OnboardingWorkerClass; intervalHours: number; lastRunAt: string | null; nextDueAt: string | null; due: boolean; lastError: string | null; running: boolean }[];
};
export function fetchOnboardingPool() {
  return fetchObservability<OnboardingPoolView>("/onboarding/pool");
}
export function fetchPostingRechecks(postingId: number) {
  return fetchObservability<{ cases: ReevaluationCaseView[] }>(`/retrieval-retry/rechecks?postingId=${postingId}`);
}

export type PostingRecheckRequestResult =
  | { state: "ok"; created: boolean; caseId: number }
  | { state: "error"; reason: string };
/** Opens (or reuses) the recheck case of a posting through the governed API (Story #614; moved to the Retrieval domain in Task #786). */
export async function requestPostingRecheck(postingId: number, condition: string, confirmTerminal = false): Promise<PostingRecheckRequestResult> {
  try {
    const res = await fetch(`${OBSERVABILITY_API_URL}/retrieval-retry/rechecks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ postingId, condition, confirmTerminal, requestedBy: "web" }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const body = (await res.json()) as { status?: string; reason?: string; data?: { created?: boolean; case?: { id: number } } };
    if (!res.ok || body.status !== "ok") return { state: "error", reason: body.reason || `HTTP ${res.status}` };
    return { state: "ok", created: body.data?.created === true, caseId: body.data?.case?.id ?? 0 };
  } catch (err) {
    return { state: "error", reason: err instanceof Error ? err.message : "network error" };
  }
}

// --- Onboarding Console read models (Taiga SCOPE Tasks #690-#692): rendered as delivered, never re-derived by the client. ---
export type QueueKind = "execution" | "discovery" | "heavy" | "retry";
export type OnboardingQueueRow = {
  position: number | null; postingId: number; url: string | null; company: string | null;
  identity: { family: string | null; lane: string }; role: string; source: string; queuedAt: string; ageSeconds: number;
  stage: string; stageLabel: string; runnable: boolean; status: string; inFlight: boolean;
  strategy: { label: string } | null; reason: string | null; nextRetryAt: string | null; waitReason: string | null; nextEligibleAt: string | null;
};
export type OnboardingQueuePage = { kind: QueueKind; rows: OnboardingQueueRow[]; nextCursor: string | null; total: number; runnable: number; nonRunnable: { inFlight: number; providerRateLimit: number; timed: number; blocked: number; other: number }; asOf: string;
  sort: { key: QueueSortKey; dir: "asc" | "desc" } | null; facets: { lanes: string[]; families: string[] } };
export type QueueSortKey = "age" | "company" | "role" | "lane";
export function fetchOnboardingQueue(kind: QueueKind, opts: { cursor?: string | null; limit?: number; lane?: string | null; family?: string | null; sort?: QueueSortKey | null; dir?: "asc" | "desc" | null } = {}) {
  const q = new URLSearchParams();
  if (opts.limit) q.set("limit", String(opts.limit));
  if (opts.cursor) q.set("cursor", opts.cursor);
  if (opts.lane) q.set("lane", opts.lane);
  if (opts.family) q.set("family", opts.family);
  if (opts.sort) { q.set("sort", opts.sort); q.set("dir", opts.dir ?? "asc"); }
  const qs = q.toString();
  return fetchObservability<OnboardingQueuePage>(`/onboarding/queues/${kind}${qs ? `?${qs}` : ""}`);
}

export type OnboardingWorkerClass = "execution" | "discovery" | "heavy" | "retry";
export type OnboardingWorkerSlotState = "idle" | "dispatching" | "starting" | "running" | "waiting";
export type OnboardingWorkerSlotView = { slot: number; state: OnboardingWorkerSlotState; workerId: string | null; claimId: string | null };
type WorkerBase = { claimId: string; workerId: string; workerClass: OnboardingWorkerClass; slot: number; workType: "posting" | "lane" | "maintenance"; lane: string | null; family: string | null; strategy: { label: string } | null; status: "starting" | "running"; claimAgeSeconds: number; heartbeatAt: string | null; runId: number | null };
type WorkerProgress = { done: number; total: number; percent: number; basis: string };
export type RetrievalWorkerView = WorkerBase & { currentPostingId: number | null; method: string | null; methodAt: string | null; lease: { owner: string; expiresAt: string } | null; progress: null };
export type DiscoveryWorkerView = WorkerBase & { step: { phase: string | null; seq: number | null; rungSize: number | null; rung: number | null; rungs: number | null }; attemptState: string; progress: WorkerProgress | null; pendingPostings: number; currentPostingId: number | null; method: string | null; methodAt: string | null; cycle: { attempted: number; conclusive: number } };
export type WorkerClassCapacityView = { max: number; active: number; dispatching: number; free: number; overCapacity: number };
export type OnboardingWorkersView = {
  asOf: string;
  maxima: Record<OnboardingWorkerClass, number>;
  classes: Record<OnboardingWorkerClass, WorkerClassCapacityView>;
  slots: Record<OnboardingWorkerClass, OnboardingWorkerSlotView[]>;
  execution: RetrievalWorkerView[];
  discovery: DiscoveryWorkerView[];
  heavy: RetrievalWorkerView[];
  retry: RetrievalWorkerView[];
};
export function fetchOnboardingWorkers() {
  return fetchObservability<OnboardingWorkersView>("/onboarding/workers");
}

// --- Lane Strategy Catalog (Taiga SCOPE Task #787): the canonical per-lane read model and its two approved actions, drawn as delivered. ---
export type LaneCatalogRow = {
  lane: string; family: string | null; lifecycle: "discovery" | "active" | "revalidating" | "blocked"; route: "execution" | "discovery" | "none";
  reason: string | null; lifecycleChangedAt: string;
  strategy: { kind: "builtin" | "recipe"; recipeId: number | null; version: number; label: string } | null;
  discovery: { method: string | null; step: string | null } | null;
  queue: { ready: number; inFlight: number; coolingDown: number; waiting: number; recovering: number; blocked: number; nextEligibleAt: string | null; total: number };
  nextEligibleAt: string | null;
  health: "ok" | "recovering" | "blocked";
  lastValidatedAt: string | null;
  actions: { action: "revalidate" | "delete"; available: boolean; reason: string | null }[];
  /** Task #893: Unresolved = every Strategy of a Discovery lane already failed once; derived by the backend from the attempt history, null otherwise. */
  unresolved: { attempts: number; lastReason: string | null; lastAt: string | null } | null;
};
export type LaneCatalogPage = { rows: LaneCatalogRow[]; total: number; asOf: string; nextCursor?: string | null };
/** Backend-owned filter/search/sort (Task #888, #893): these are query parameters of GET /onboarding/lane-catalog, nothing is computed in the client. */
export type LaneCatalogQuery = { lifecycle?: string; unresolved?: string; search?: string; sort?: string; dir?: string };
export function fetchLaneCatalog(query: LaneCatalogQuery = {}) {
  const qs = new URLSearchParams(Object.entries(query).filter((e): e is [string, string] => !!e[1])).toString();
  return fetchObservability<LaneCatalogPage>(`/onboarding/lane-catalog${qs ? `?${qs}` : ""}`);
}
export type LaneActionResult = { state: "ok" } | { state: "error"; reason: string };
/** The two approved Catalog actions; the backend owner decides, the answer (409 Blocked, 404, 423 fence) is shown as delivered. */
export async function runLaneAction(lane: string, action: "revalidate" | "delete"): Promise<LaneActionResult> {
  try {
    const url = `${OBSERVABILITY_API_URL}/onboarding/lanes/${encodeURIComponent(lane)}${action === "revalidate" ? "/revalidate" : ""}`;
    const res = await fetch(url, { method: action === "revalidate" ? "POST" : "DELETE", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const body = (await res.json()) as { status?: string; reason?: string };
    return !res.ok || body.status !== "ok" ? { state: "error", reason: body.reason || `HTTP ${res.status}` } : { state: "ok" };
  } catch (err) {
    return { state: "error", reason: err instanceof Error ? err.message : "network error" };
  }
}

/** One coherent backend snapshot of an operational screen (Story #880); `params` is the screen's own request-driven view state. */
export function fetchScreenSnapshot<V>(screen: string, params: Record<string, unknown> = {}) {
  const p = Object.keys(params).length > 0 ? `?p=${encodeURIComponent(JSON.stringify(params))}` : "";
  // A snapshot may legitimately take longer than one cadence (the backend logs it as degraded/warning); it is only given up on after
  // three cadences, so a slow build lands as a late snapshot instead of an endless timeout.
  return fetchObservability<import("./screen-snapshot.ts").SnapshotEnvelope<V>>(`/screens/${screen}${p}`, SNAPSHOT_TIMEOUT_MS);
}
