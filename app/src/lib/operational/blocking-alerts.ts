// blocking-alerts.ts - everything that leaves SCOPE not working, as ONE list (PO 2026-12-27). Pure: it adds no health rule of its
// own; it picks the blocking findings of the existing sources (Runtime Control, Health issues, Gmail access, AI work queue).
import { isRenewalNeeded, type SchedulerEntry } from "./dashboard-status.ts";
import type { HealthIssue } from "./health-issues.ts";
import { isWorkerDown, type WorkerModule } from "./operations-overview.ts";
import { schedulerLabel } from "./monitored-systems.ts";

export type BlockingAlert = { id: string; what: string; why: string; href: string; label: string; /** The fix is the Gmail renewal flow. */ renew?: boolean };

export type BlockingAlertsInput = {
  scopeState: string;
  modules: WorkerModule[];
  issues: HealthIssue[];
  schedulers: SchedulerEntry[];
  queue: { agent: string; items: { status: string; createdAt: string; agent: string | null; error: string | null }[] };
  nowMs: number;
};

/** An AI task that waits this long while nothing runs is not being picked up. */
export const QUEUE_STUCK_AFTER_MS = 30 * 60_000;
const NOT_SIGNED_IN = /installed and authenticated|not authenticated|please log ?in|sign[ -]?in required|unauthorized/i;
const WORKERS = "/observability#workers";

function collectionAlerts({ scopeState, modules }: BlockingAlertsInput): BlockingAlert[] {
  if (scopeState !== "running") {
    return [{ id: "scope-stopped", what: `SCOPE is ${scopeState.replaceAll("_", " ")}`, why: "Nothing new is collected or ranked.", href: WORKERS, label: "Start SCOPE" }];
  }
  const down = modules.filter(isWorkerDown);
  if (down.length) {
    return [{ id: "workers-down", what: `Workers not running: ${down.map((m) => m.moduleKey).join(", ")}`, why: "Their part of the pipeline is stopped.", href: WORKERS, label: "Open workers" }];
  }
  if (modules.some((m) => m.moduleKey === "scan" && m.desired !== "on")) {
    return [{ id: "scan-off", what: `${schedulerLabel("scan")} is turned off`, why: "No new job is searched.", href: WORKERS, label: "Turn it on" }];
  }
  return [];
}

function gmailAlerts({ schedulers }: BlockingAlertsInput): BlockingAlert[] {
  const entry = schedulers.find((s) => s.name === "gmail-intake");
  if (!entry) return [];
  const never = entry.credential?.permission === "none" && !entry.credential.updatedAt;
  if (!never && !isRenewalNeeded(entry)) return [];
  return [{
    id: "email-intake",
    what: never ? "Email collection is off: Gmail was never authorized" : "Email collection stopped: Gmail access must be renewed",
    why: "No email reply or job alert is being read.",
    href: "/observability/health?issue=email-intake",
    label: "Renew email access",
    renew: true,
  }];
}

function healthAlerts({ issues }: BlockingAlertsInput): BlockingAlert[] {
  return issues.filter((i) => i.severity === "error").map((i) => ({ id: i.id, what: i.title, why: i.impact, href: `/observability/health?issue=${i.id}`, label: "See cause" }));
}

function queueAlerts({ queue, nowMs }: BlockingAlertsInput): BlockingAlert[] {
  const alerts: BlockingAlert[] = [];
  const finished = queue.items.find((i) => i.status === "done" || i.status === "failed"); // newest first
  if (finished?.status === "failed" && finished.agent === queue.agent && NOT_SIGNED_IN.test(finished.error ?? "")) {
    alerts.push({ id: "ai-sign-in", what: "The selected AI tool is not signed in", why: "Its last task failed: " + finished.error, href: "/config#ai-tool", label: "Open AI tool" });
  }
  const stuck = !queue.items.some((i) => i.status === "running") && queue.items.some((i) => i.status === "waiting" && nowMs - Date.parse(i.createdAt) > QUEUE_STUCK_AFTER_MS);
  if (stuck) alerts.push({ id: "queue-stuck", what: "AI queue is stuck", why: "A task has waited over 30 minutes and nothing is running.", href: "/jobs", label: "Open queue" });
  return alerts;
}

export function buildBlockingAlerts(input: BlockingAlertsInput): BlockingAlert[] {
  const all = [...collectionAlerts(input), ...gmailAlerts(input), ...healthAlerts(input), ...queueAlerts(input)];
  return all.filter((a, i) => all.findIndex((b) => b.id === a.id) === i);
}
