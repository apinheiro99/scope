// screens/index.ts — Story #880 / Task #881: one builder per operational screen. A builder composes the canonical readers
// of that screen (the same functions the existing routes call, never an HTTP call to this API, never copied SQL) and the
// canonical derivations (health issues, monitored systems, next action), so the web only renders. A reader that throws
// fails the whole snapshot (explicit); a legitimate `no_data` stays a state of its section.
import os from "node:os";
import { getDriver } from "../db.ts";
import { readFence, maintenanceFenceActive } from "../../maintenance/state.ts";
import { readSchedulersPayload } from "../routes/schedulers.ts";
import { readRankRunsEnvelope } from "../routes/rank-runs.ts";
import { model as readRuntimeControl } from "../routes/runtime-control.ts";
import { readBackupCatalog, readMaintenanceStatus } from "../routes/maintenance.ts";
import { readRetrievalItems, readRetrievalSummary } from "../routes/retrieval-retry.ts";
import { getPipelineComponentsAsync } from "../../lib/read/pipeline-components.ts";
import { readFailedRunsAsync, readFlowAsync, readLastSuccessesAsync } from "../../lib/read/operations-evidence.ts";
import { readDashboardSupplyAsync } from "../../lib/read/dashboard-supply.ts";
import { getPoolWorkers } from "../../onboarding-pool-workers.ts";
import { readWorkerCapacitySnapshot } from "../../onboarding-worker-capacity.ts";
import { readSupervisorStatus } from "../../onboarding-pool-view.ts";
import { QUEUE_KINDS, loadQueueInputs, readQueue, type QueueInputs, type QueueKind } from "../../onboarding-queues.ts";
import { pendingByLane, readReadiness } from "../../onboarding-readiness.ts";
import { readLaneCatalog, type CatalogQuery } from "../../lane-catalog-read.ts";
import { getPostingsSummaryAsync, postingsTableIsEmptyAsync } from "../../lib/read/postings.ts";
import { listApplicationsAsync } from "../../lib/read/applications.ts";
import { isRetrievalView, RETRIEVAL_VIEWS } from "../../lib/read/retrieval-queue.ts";
import { readAnalytics, periodDays } from "../../analytics/overview.ts";
import { buildHealthIssues, buildMonitoredSystems, systemsOverview, healthUnits, worstHealthIssue, badgeCount } from "../../lib/operational/health-issues.ts";
import { buildBlockingAlerts } from "../../lib/operational/blocking-alerts.ts";
import { AiQueue } from "../../ai-queue/queue.ts";
import { buildOperationsOverview } from "../../lib/operational/operations-overview.ts";
import { computeNextAction, schedulerPillStatus, type SchedulersData } from "../../lib/operational/dashboard-status.ts";
import { readResumesView } from "../../resume-match/resumes-view.ts";
import { readLogFeed } from "../../observability/component-log.ts";

/** Section = the same ok / no_data / error envelope every read route answers. */
export type Section<T> = { status: "ok"; data: T } | { status: "no_data"; reason: string };

export class ScreenParamError extends Error {}

export const SCREENS = ["shell", "dashboard", "health", "onboarding", "observability", "pipeline", "config", "analytics", "logs"] as const;
export type ScreenName = (typeof SCREENS)[number];
export const isScreenName = (s: string): s is ScreenName => (SCREENS as readonly string[]).includes(s);

type Params = Record<string, unknown>;

const ok = <T>(data: T): Section<T> => ({ status: "ok", data });
/** The derivations were written against the web's ObservabilityResult; the envelope maps 1:1. */
function asResult<T>(s: Section<T>): { state: "ok"; data: T } | { state: "no_data"; reason: string } {
  return s.status === "ok" ? { state: "ok", data: s.data } : { state: "no_data", reason: s.reason };
}

/** schedulers + rank runs + everything derived from them (Dashboard, Health, Config, shell badge share ONE derivation). */
async function operationalCore() {
  const schedulersData = await readSchedulersPayload();
  const schedulers = { status: "ok" as const, data: schedulersData };
  const rankRuns = await readRankRunsEnvelope();
  const schedResult = asResult(schedulers) as { state: "ok"; data: SchedulersData };
  const rankResult = asResult(rankRuns);
  const issues = buildHealthIssues(schedResult);
  const systems = buildMonitoredSystems(schedResult, rankResult);
  return { schedulers, rankRuns, issues, systems };
}

/** The operational core plus the pipeline components, and the one verdict over all of them: the Dashboard headline, the Health
 *  counters and cards and the sidebar badge can never disagree. */
async function healthCore() {
  const [core, components] = await Promise.all([operationalCore(), getPipelineComponentsAsync(getDriver())]);
  // A job card shows the SAME status pill Health/Dashboard show for that scheduler (the backend value alone could contradict it).
  const schedResult = asResult(core.schedulers) as { state: "ok"; data: SchedulersData };
  const pipelineComponents = {
    ...components,
    components: components.components.map((c) => {
      if (!c.schedulerKey || c.kind !== "job") return c;
      const pill = schedulerPillStatus(schedResult, c.schedulerKey);
      return { ...c, status: pill.status, reason: pill.detail };
    }),
  };
  const units = healthUnits(core.systems, [...pipelineComponents.components, ...pipelineComponents.infrastructure]);
  return { ...core, pipelineComponents, units, overview: systemsOverview(units) };
}

function objectParam(params: Params, key: string): Record<string, unknown> {
  const v = params[key];
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

async function queuePage(kind: QueueKind, p: Record<string, unknown>, nowIso: string, shared?: QueueInputs) {
  try {
    return await readQueue(getDriver(), kind, nowIso, { limit: num(p.limit) ?? 50, cursor: undefined, lane: str(p.lane), family: str(p.family), sort: str(p.sort), dir: str(p.dir) }, shared);
  } catch (e) {
    if (e instanceof Error && (e.message === "invalid cursor" || e.message === "invalid sort")) throw new ScreenParamError(e.message);
    throw e;
  }
}

const BUILDERS: Record<ScreenName, (params: Params, nowMs: number) => Promise<unknown>> = {
  /** What every page shows: the sidebar Health badge (the same counters Health renders) and the blocking alerts. */
  async shell(_params, nowMs) {
    const [core, runtime, queue] = await Promise.all([healthCore(), readRuntimeControl(), new AiQueue(getDriver()).list()]);
    const alerts = buildBlockingAlerts({ scopeState: runtime.scope.state, modules: runtime.modules, issues: core.issues, schedulers: (core.schedulers.data as SchedulersData).schedulers, queue, nowMs });
    return { healthBadge: badgeCount(core.overview.counts), alerts, agent: queue.agent };
  },

  async dashboard(_params, nowMs) {
    const [core, supply] = await Promise.all([healthCore(), readDashboardSupplyAsync(getDriver(), nowMs)]);
    const worstIssue = worstHealthIssue(core.issues);
    const failingUnit = core.units.find((u) => u.severity === "error");
    const nextAction = computeNextAction({
      hasBlockingError: core.overview.counts.critical > 0,
      overdueFollowups: supply.followUpsDue ?? 0,
      awaitingDecision: supply.awaitingDecision,
      freshUnevaluated: supply.freshMatches ?? 0,
      blockingIssue: worstIssue?.severity === "error" ? { source: worstIssue.source, diagnosis: worstIssue.diagnosis, anchor: worstIssue.anchor }
        : failingUnit ? { source: failingUnit.name, diagnosis: failingUnit.reason, anchor: failingUnit.id } : null,
    });
    return { schedulers: core.schedulers, rankRuns: core.rankRuns, systems: core.systems, overview: core.overview, nextAction, summary: supply };
  },

  async health() {
    const core = await healthCore();
    return { schedulers: core.schedulers, rankRuns: core.rankRuns, issues: core.issues, systems: core.systems, overview: core.overview, pipelineComponents: ok(core.pipelineComponents) };
  },

  async onboarding(params) {
    const nowIso = new Date().toISOString();
    // One generation: one readiness/pending snapshot is shared by pool, workers, both queue pages and the catalog.
    const db = getDriver();
    const readiness = await readReadiness(db, nowIso);
    const [queueInputs, pending] = await Promise.all([
      loadQueueInputs(db, nowIso, readiness),
      pendingByLane(db, nowIso, readiness),
    ]);
    const capacity = await readWorkerCapacitySnapshot(db, nowIso);
    const [workers, execution, discovery, heavy, retry, supervisor] = await Promise.all([
      getPoolWorkers(db, nowIso, { capacity }),
      queuePage("execution", objectParam(params, "execution"), nowIso, queueInputs),
      queuePage("discovery", objectParam(params, "discovery"), nowIso, queueInputs),
      queuePage("heavy", objectParam(params, "heavy"), nowIso, queueInputs),
      queuePage("retry", objectParam(params, "retry"), nowIso, queueInputs),
      readSupervisorStatus(db, nowIso, { fenceActive: maintenanceFenceActive() }),
    ]);
    const c = objectParam(params, "catalog");
    const query: CatalogQuery = {
      lifecycle: str(c.lifecycle), unresolved: str(c.unresolved), lane: str(c.lane), search: str(c.search), family: str(c.family),
      strategyKind: str(c.strategyKind), sort: str(c.sort), dir: str(c.dir), limit: num(c.limit), cursor: str(c.cursor),
    };
    const laneCatalog = await readLaneCatalog(db, nowIso, query, { workers, queueInputs, catalog: readiness.catalog });
    const moduleState = (await db.query<{ desired: string; operational: string | null }>(
      "SELECT m.desired, s.operational FROM runtime_modules m LEFT JOIN runtime_module_state s ON s.module_key=m.module_key WHERE m.module_key='onboarding'"))[0] ?? null;
    const diagnostics = Object.fromEntries((["execution", "discovery", "heavy", "retry"] as const).map((kind) => {
      const queue = { execution, discovery, heavy, retry }[kind];
      const cap = workers.classes[kind];
      const reason = cap.active > 0 ? "running"
        : cap.dispatching > 0 ? "dispatching"
        : queue.runnable === 0 ? "no_runnable_work"
        : moduleState?.desired !== "on" ? "module_stopped"
        : !supervisor.alive ? "supervisor_not_running"
        : "waiting_next_pass";
      return [kind, { reason, runnable: queue.runnable, active: cap.active, dispatching: cap.dispatching, free: cap.free, nonRunnable: queue.nonRunnable }];
    }));
    return { workers, execution, discovery, heavy, retry, diagnostics, laneCatalog };
  },

  /** The verdict and its evidence; job problems come from the same core Health renders, process problems from Runtime Control. */
  async observability(_params, nowMs) {
    const db = getDriver();
    const [core, runtime, lastSuccess, failedRuns, flow] = await Promise.all([
      operationalCore(), readRuntimeControl(), readLastSuccessesAsync(db), readFailedRunsAsync(db, nowMs), readFlowAsync(db, nowMs),
    ]);
    return {
      overview: buildOperationsOverview({ scopeState: runtime.scope.state, modules: runtime.modules, issues: core.issues, systems: core.systems, lastSuccess, failedRuns, flow, machine: { load5: os.loadavg()[1], cpus: os.availableParallelism() } }),
      retentionDays: core.schedulers.data.schedulerOccurrencesRetention.days,
      schedulers: core.schedulers,
      runtime,
    };
  },

  async analytics(params, nowMs) {
    const days = periodDays(params.days);
    if (days === null) throw new ScreenParamError("days must be 7, 30 or 90");
    return readAnalytics(getDriver(), days, nowMs);
  },

  async logs(params) {
    return readLogFeed({ days: Number(params.days) || undefined, component: str(params.component), level: str(params.level), search: str(params.search) });
  },

  async pipeline(params) {
    const view = str(params.view);
    if (view !== undefined && !isRetrievalView(view)) throw new ScreenParamError(`view must be one of ${RETRIEVAL_VIEWS.join(", ")}`);
    return {
      retrieval: await readRetrievalSummary(),
      items: view ? await readRetrievalItems(view) : null,
      ...(await readPipelineTables()),
    };
  },

  /** Backup status and catalog stay readable while the database is fenced (a restore reports its progress here); the DB-backed schedule cards say so explicitly instead. */
  async config() {
    const maintenance = await readMaintenanceStatus();
    const catalog = readBackupCatalog();
    const fence = readFence();
    if (fence.active) {
      return { maintenance, catalog, operational: { status: "no_data" as const, reason: "database maintenance in progress" } };
    }
    const core = await operationalCore();
    return { maintenance, catalog, operational: ok({ schedulers: core.schedulers }) };
  },
};

/**
 * The Pipeline's inbox count and tracker rows, from the same read models GET /postings, /ranking and /applications use (the web page
 * used to fetch them through RSC on every root refresh). Same shapes the web's inbox-source / application-source produce.
 */
async function readPipelineTables() {
  const db = getDriver();
  // Only the count: the rows are paged by the web's /api/inbox.
  const inboxPending = (await getPostingsSummaryAsync(db)).byState.pending;
  const inboxStatus = inboxPending ? { state: "ok" as const } : { state: "no_data" as const, reason: await postingsTableIsEmptyAsync(db) ? "postings table is empty" : "no pending or processed postings" };
  const applications = (await listApplicationsAsync(db)).map(({ n, date, company, via, role, score, status, pdf, report, notes }) => ({ n, date, company, via, role, score, status, pdf, report, notes }));
  return { inboxPending, inboxStatus, applications, resumes: await readResumesView(db) };
}

export async function buildScreen(screen: ScreenName, params: Params, nowMs: number): Promise<unknown> {
  return BUILDERS[screen](params, nowMs);
}

export { QUEUE_KINDS };
