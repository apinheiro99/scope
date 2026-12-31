import { readStructuredLogTail, type LogLine } from "./logger.ts";

export class OnboardingEventsQueryError extends Error {
  status = 400;
}

export type OnboardingEventWorkerClass = "execution" | "discovery" | "heavy" | "retry";

export interface OnboardingEvent {
  ts: string;
  level: string;
  component: string;
  event: string | null;
  runId: string;
  passId: string | null;
  lane: string | null;
  postingId: number | null;
  postingIds: number[];
  workerId: string | null;
  workerClass: OnboardingEventWorkerClass | null;
  disposition: string | null;
  action: string | null;
  stage: string | null;
  reason: string | null;
  httpStatus: number | null;
  retryAfterSeconds: number | null;
  nextRetryAt: string | null;
  metadata: Record<string, unknown>;
}

const WORKER_CLASSES = new Set<OnboardingEventWorkerClass>(["execution", "discovery", "heavy", "retry"]);
const asObject = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const asString = (v: unknown): string | null => typeof v === "string" && v.length > 0 ? v : null;
const asNumber = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
const postingIdsOf = (m: Record<string, unknown>): number[] => {
  const ids = Array.isArray(m.postingIds) ? m.postingIds.filter((x): x is number => typeof x === "number" && Number.isInteger(x)) : [];
  const one = asNumber(m.postingId);
  return one !== null && !ids.includes(one) ? [one, ...ids] : ids;
};

function normalize(line: LogLine): OnboardingEvent {
  const m = asObject(line.metadata);
  const workerClassRaw = asString(m.workerClass) ?? asString(m.mode) ?? asString(m.class);
  const workerClass = workerClassRaw && WORKER_CLASSES.has(workerClassRaw as OnboardingEventWorkerClass)
    ? workerClassRaw as OnboardingEventWorkerClass : null;
  const ids = postingIdsOf(m);
  return {
    ts: line.ts,
    level: line.level,
    component: line.component,
    event: line.event ?? null,
    runId: line.runId,
    passId: asString(m.passId),
    lane: asString(m.lane) ?? asString(m.provider),
    postingId: asNumber(m.postingId) ?? ids[0] ?? null,
    postingIds: ids,
    workerId: asString(m.worker) ?? asString(m.workerId) ?? asString(m.leaseOwner) ?? asString(m.owner),
    workerClass,
    disposition: asString(m.disposition),
    action: asString(m.action),
    stage: asString(m.stage) ?? asString(m.method) ?? asString(m.nextStage),
    reason: asString(m.reason),
    httpStatus: asNumber(m.httpStatus),
    retryAfterSeconds: asNumber(m.retryAfterSeconds),
    nextRetryAt: asString(m.nextRetryAt) ?? asString(m.until),
    metadata: m,
  };
}

const boundedInt = (raw: unknown, fallback: number, min: number, max: number, name: string): number => {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new OnboardingEventsQueryError(`${name} must be an integer from ${min} to ${max}`);
  return n;
};

export function readOnboardingEvents(q: Record<string, unknown> = {}): {
  events: OnboardingEvent[];
  totalMatched: number;
  asOf: string;
  filters: Record<string, unknown>;
} {
  const limit = boundedInt(q.limit, 200, 1, 500, "limit");
  const sinceMinutes = boundedInt(q.sinceMinutes, 30, 1, 1440, "sinceMinutes");
  const lane = typeof q.lane === "string" && q.lane.trim() ? q.lane.trim().toLowerCase() : null;
  const event = typeof q.event === "string" && q.event.trim() ? q.event.trim() : null;
  const runId = typeof q.runId === "string" && q.runId.trim() ? q.runId.trim() : null;
  const worker = typeof q.worker === "string" && q.worker.trim() ? q.worker.trim() : null;
  const workerClassRaw = typeof q.workerClass === "string" && q.workerClass.trim() ? q.workerClass.trim() : null;
  if (workerClassRaw && !WORKER_CLASSES.has(workerClassRaw as OnboardingEventWorkerClass)) throw new OnboardingEventsQueryError("workerClass must be execution, discovery, heavy, or retry");
  let postingId: number | null = null;
  if (q.postingId !== undefined && q.postingId !== null && q.postingId !== "") {
    postingId = Number(q.postingId);
    if (!Number.isInteger(postingId) || postingId <= 0) throw new OnboardingEventsQueryError("postingId must be a positive integer");
  }

  const asOfMs = Date.now();
  // Over-read bounded tails so filters do not starve the requested page.
  const lines = readStructuredLogTail({
    components: ["onboarding-trace", "retrieval-retry-task"],
    days: sinceMinutes > 720 ? 2 : 1,
    sinceMs: asOfMs - sinceMinutes * 60_000,
    limit: Math.min(2000, Math.max(limit * 8, 500)),
  });
  const matched = lines.map(normalize).filter((e) => {
    if (lane && e.lane?.toLowerCase() !== lane) return false;
    if (postingId !== null && !e.postingIds.includes(postingId) && e.postingId !== postingId) return false;
    if (event && e.event !== event && !e.event?.startsWith(event)) return false;
    if (runId && e.runId !== runId && e.passId !== runId) return false;
    if (worker && e.workerId !== worker) return false;
    if (workerClassRaw && e.workerClass !== workerClassRaw) return false;
    return true;
  });
  return {
    events: matched.slice(0, limit),
    totalMatched: matched.length,
    asOf: new Date(asOfMs).toISOString(),
    filters: { lane, postingId, event, runId, worker, workerClass: workerClassRaw, sinceMinutes, limit },
  };
}
