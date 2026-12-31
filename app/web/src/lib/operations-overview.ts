// GENERATED MIRROR of src/lib/operational/operations-overview.ts — do not edit here; the backend owns this rule (npm: node scripts/sync-operational-mirror.ts).
// operations-overview.ts - the Observability verdict: one sentence, what needs action now, where the flow is stuck, how fresh each
// worker is and why runs failed. Pure: the readers bring the evidence, the web only renders the result. It adds no health rule of its
// own; job problems come from health-issues.ts and process problems from the runtime-control model.
import { diagnoseFromEvidence, type HealthAction, type HealthIssue, type MonitoredSystem } from "./health-issues.ts";
import { MONITORED_SYSTEM_DEFS } from "./monitored-systems.ts";

export type Tone = "ok" | "attention" | "error" | "unknown";
export type FailedRun = { jobKey: string; failedAt: string; failureClass: string | null; errorMessage: string | null };
export type FlowStageId = "collected" | "extracted" | "postings" | "ranked";
/** `waiting` is null where the stage has no queue to measure. */
export type FlowStageEvidence = { id: FlowStageId; done: number; lastAt: string | null; waiting: number | null; failed: number };
export type WorkerModule = {
  moduleKey: string;
  desired: string;
  operational: string | null;
  attention: { code: string; detail: string }[];
};

/** Average number of processes that wanted a CPU over the last 5 minutes, and how many CPUs there are. */
export type MachineLoad = { load5: number; cpus: number };

export type ActionItem = { id: string; tone: "error" | "attention"; title: string; why: string; action: HealthAction };
export type FlowStage = FlowStageEvidence & { state: "moving" | "stuck" | "quiet" };
export type WorkerFreshness = { key: string; label: string; process: "up" | "down" | "off"; tone: Tone; lastSuccessAt: string | null; lastRunAt: string | null; nextRun: string | null; healthHref: string | null };
export type FailureGroup = { id: string; jobLabel: string; cause: string; count: number; lastAt: string; recovered: boolean; example: string | null; healthHref: string | null };
export type OperationsOverview = { tone: Tone; sentence: string; actions: ActionItem[]; flow: FlowStage[]; workers: WorkerFreshness[]; failures: FailureGroup[] };

export type OverviewInput = {
  scopeState: string;
  modules: WorkerModule[];
  issues: HealthIssue[];
  systems: MonitoredSystem[];
  lastSuccess: Record<string, string>;
  failedRuns: FailedRun[];
  flow: FlowStageEvidence[];
  machine: MachineLoad;
};

const OPEN_WORKERS: HealthAction = { label: "Open workers", kind: "primary", href: "/observability#workers" };
const NOT_RUNNING_CODES = ["heartbeat_stale", "never_reported"];
const WORK_NAME: Record<string, string> = { onboarding: "Onboarding" };
const STAGE_NAME: Record<FlowStageId, string> = { collected: "Collection", extracted: "Extraction", postings: "Postings", ranked: "Ranking" };
/** The Health system that explains a stuck stage; extraction has none, so it opens the page itself. */
const STAGE_HREF: Partial<Record<FlowStageId, string>> = { ranked: "/observability/health?issue=rank" };

const systemOf = (jobKey: string) => MONITORED_SYSTEM_DEFS.find((d) => d.schedulerName === jobKey);
const labelOf = (jobKey: string): string => systemOf(jobKey)?.label ?? WORK_NAME[jobKey] ?? jobKey;
const healthHrefOf = (jobKey: string): string | null => { const s = systemOf(jobKey); return s ? `/observability/health?issue=${s.id}` : null; };
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Wanted ON, but the process is gone: its heartbeat stopped, it never reported, or it reports itself stopped. */
export function isWorkerDown(m: WorkerModule): boolean {
  return m.desired === "on" && (m.operational === "stopped" || m.attention.some((a) => NOT_RUNNING_CODES.includes(a.code)));
}

/** A stage is stuck when work waits for it and it finished nothing in the window; no work and no output is only quiet. */
export function flowState(s: FlowStageEvidence): FlowStage["state"] {
  if (s.done > 0) return "moving";
  return (s.waiting ?? 0) > 0 ? "stuck" : "quiet";
}

/** Same job + same cause = one group. Ids, times and paths in the message do not make a new cause. */
export function groupFailures(runs: FailedRun[], lastSuccess: Record<string, string>): FailureGroup[] {
  const groups = new Map<string, FailureGroup>();
  for (const run of runs) {
    const message = run.errorMessage?.replace(/(\/[\w.-]+)+/g, "<path>").replace(/\d+/g, "#") ?? "";
    const id = [run.jobKey, run.failureClass ?? "", message].join("|");
    const known = groups.get(id);
    if (known) {
      known.count += 1;
      if (Date.parse(run.failedAt) > Date.parse(known.lastAt)) known.lastAt = run.failedAt;
      continue;
    }
    const { diagnosis } = diagnoseFromEvidence(run.errorMessage);
    const cause = run.failureClass && run.failureClass !== "unknown" ? run.failureClass.replaceAll("_", " ") : diagnosis;
    groups.set(id, { id, jobLabel: labelOf(run.jobKey), cause, count: 1, lastAt: run.failedAt, recovered: false, example: run.errorMessage, healthHref: healthHrefOf(run.jobKey) });
  }
  for (const [id, g] of groups) {
    const success = lastSuccess[id.slice(0, id.indexOf("|"))];
    g.recovered = success !== undefined && Date.parse(success) > Date.parse(g.lastAt);
  }
  return [...groups.values()].sort((a, b) => Number(a.recovered) - Number(b.recovered) || Date.parse(b.lastAt) - Date.parse(a.lastAt));
}

/** Above this many waiting processes per CPU, database and browser work starts to time out. */
const OVERLOAD_PER_CPU = 2;

function machineActions({ load5, cpus }: MachineLoad): ActionItem[] {
  if (load5 <= cpus * OVERLOAD_PER_CPU) return [];
  return [{
    id: "machine-overloaded",
    tone: "attention",
    title: "The machine is overloaded",
    why: `Load is ${Math.round(load5)} on ${plural(cpus, "CPU")} (5-minute average), so runs can time out. Fewer onboarding workers lower it.`,
    action: { label: "Open worker limits", kind: "primary", href: "/observability/setup#onboarding_worker_limits" },
  }];
}

function workerActions(modules: WorkerModule[]): ActionItem[] {
  const wanted = modules.filter((m) => m.desired === "on");
  const down = wanted.filter(isWorkerDown);
  if (down.length === 0) return [];
  const all = down.length === wanted.length;
  const names = down.map((m) => labelOf(m.moduleKey)).join(", ");
  return [{
    id: "workers-down",
    tone: "error",
    title: all ? "No worker is running" : `${plural(down.length, "worker")} not running: ${names}`,
    why: all ? "Nothing is collected, extracted or ranked until the workers are started." : "Its part of the pipeline does not advance until it is started.",
    action: OPEN_WORKERS,
  }];
}

function issueActions(issues: HealthIssue[], modules: WorkerModule[]): ActionItem[] {
  const down = new Set(modules.filter(isWorkerDown).map((m) => systemOf(m.moduleKey)?.id));
  return issues.flatMap((issue): ActionItem[] => {
    if (issue.severity !== "error" && issue.severity !== "attention") return [];
    const renew = issue.actions.find((a) => a.intent === "renew-email-access" && a.kind === "primary");
    // A stopped worker already explains why its job is late; an expired credential would still block it after the start.
    if (down.has(issue.id) && !renew) return [];
    return [{ id: issue.id, tone: issue.severity, title: issue.title, why: issue.diagnosisExplanation ?? issue.impact, action: renew ?? { label: "See cause and log", kind: "primary", href: `/observability/health?issue=${issue.id}` } }];
  });
}

function stuckActions(flow: FlowStage[]): ActionItem[] {
  return flow.filter((s) => s.state === "stuck").map((s) => ({
    id: `stuck-${s.id}`,
    tone: "attention",
    title: `${STAGE_NAME[s.id]} is stuck`,
    why: `${plural(s.waiting ?? 0, "item")} waiting and none finished in the last 24 hours.`,
    action: { label: "Open Health", kind: "primary", href: STAGE_HREF[s.id] ?? "/observability/health" },
  }));
}

export function buildOperationsOverview(input: OverviewInput): OperationsOverview {
  const { scopeState, modules, issues, systems, lastSuccess } = input;
  const flow = input.flow.map((s) => ({ ...s, state: flowState(s) }));
  const failures = groupFailures(input.failedRuns, lastSuccess);
  const workers = modules.map((m): WorkerFreshness => {
    const system = systems.find((s) => s.id === systemOf(m.moduleKey)?.id);
    const process = m.desired !== "on" ? "off" : isWorkerDown(m) ? "down" : "up";
    const reported: Tone = system?.severity ?? (m.attention.length > 0 ? "attention" : "ok");
    return {
      key: m.moduleKey, label: labelOf(m.moduleKey), process, tone: process === "down" ? "error" : reported,
      lastSuccessAt: lastSuccess[m.moduleKey] ?? null,
      lastRunAt: system && system.lastRunAt !== "unknown" ? system.lastRunAt : null,
      nextRun: process === "up" ? system?.nextRun ?? null : null,
      healthHref: healthHrefOf(m.moduleKey),
    };
  });

  if (scopeState !== "running") {
    const stopped: ActionItem = { id: "scope-stopped", tone: "attention", title: `SCOPE is ${scopeState.replaceAll("_", " ")}`, why: "No new job arrives until it is started again.", action: OPEN_WORKERS };
    return { tone: "attention", sentence: "SCOPE is not running, so no new job is coming in.", actions: [stopped, ...issueActions(issues, modules).filter((a) => a.action.intent)], flow, workers, failures };
  }

  const actions = [...workerActions(modules), ...issueActions(issues, modules), ...machineActions(input.machine), ...stuckActions(flow)].sort((a, b) => Number(b.tone === "error") - Number(a.tone === "error"));
  const unconfirmed = workers.filter((w) => w.process === "up" && w.tone === "unknown").length;
  const [tone, sentence] = ((): [Tone, string] => {
    if (modules.length === 0) return ["unknown", "No worker has reported, so the state of SCOPE is not known."];
    if (modules.every((m) => m.desired !== "on")) return ["attention", "Every worker is turned off, so no new job is coming in."];
    if (actions.some((a) => a.id === "workers-down")) return ["error", "New jobs are not coming in: workers are not running."];
    if (actions.some((a) => a.id === "email-intake" && a.tone === "error")) return ["error", "Jobs from e-mail are not coming in: the last intake failed."];
    if (actions.length > 0) return ["attention", `SCOPE is running, but ${plural(actions.length, "thing")} ${actions.length === 1 ? "needs" : "need"} your attention.`];
    if (unconfirmed > 0) return ["unknown", `SCOPE is running; ${plural(unconfirmed, "worker")} ${unconfirmed === 1 ? "has" : "have"} no confirmed run yet.`];
    return ["ok", "SCOPE is running and nothing needs you."];
  })();
  return { tone, sentence, actions, flow, workers, failures };
}
