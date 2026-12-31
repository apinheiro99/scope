// persistence-role: read-model — declared read contract over canonical tables; no writes outside its own derived rows, no I/O
// src/onboarding-queues.ts — canonical four-class onboarding queue read model (ADR-0093).
// Membership is DERIVED on every read from canonical records through the shared pure contracts of
// onboarding-strategy.ts (resolveStrategy via laneStrategy, stageOf, pickOrder): no queue column, no physical move, no per-posting
// UPDATE. Promoting or invalidating a lane strategy therefore reclassifies its whole pending cohort on the next read.
//   execution = due first-attempt work whose lane resolves to Execution.
//   discovery = due work whose lane still needs Discovery/Recovery.
//   retry     = Delayed Retry: ANY work whose posting next-at or fresh provider rate-limit gate says "not now"; once due it re-routes.
//   heavy     = due retry-exhausted work escalated to Heavy Discovery (expensive/browser-heavy strategy discovery).
// Task #786: the transient General Intake queue (stage V0) is gone; a posting not yet attempted is in no queue until its lane resolves.
// Ordering: all four worker queues use the SAME canonical pickOrder. Paging is keyset on the sort
// tuple (never offset), so concurrent intake/completion cannot duplicate or skip a row of an already-served page.
import type { DbDriver } from "./db/driver.ts";
import { listClaims } from "./onboarding-claims.ts";
import { laneStrategies } from "./onboarding-lane-read.ts";
import { onboardingScopeOf } from "./onboarding-eligibility-store.ts";
import { isWorkerRunnable, readReadiness } from "./onboarding-readiness.ts";
import { pickOrder, providerFamilyOf, stageOf, STAGE_LABEL, type Group, type PickCandidate, type Stage, type Strategy } from "./onboarding-strategy.ts";

export const QUEUE_KINDS = ["execution", "discovery", "heavy", "retry"] as const;
export type QueueKind = (typeof QUEUE_KINDS)[number];
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

export const SORT_KEYS = ["age", "company", "role", "lane"] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export type SortDir = "asc" | "desc";
/** sort/dir unset = canonical order (pickOrder / arrival). `position` always stays the canonical pick position. */
export interface QueueQuery { limit?: number; cursor?: string | null; lane?: string | null; family?: string | null; sort?: string | null; dir?: string | null }

export interface QueueRow {
  /** 1-based place among RUNNABLE rows in pick order; null when waiting/cooling/blocked (no false runnable position). */
  position: number | null;
  postingId: number;
  url: string | null;
  /** Canonical company name, or null: the UI must show `identity` instead of inventing one. */
  company: string | null;
  identity: { family: string | null; lane: string };
  role: string;
  source: string;
  queuedAt: string;
  ageSeconds: number;
  stage: Stage;
  stageLabel: string;
  runnable: boolean;
  /** Worker-queue state: ready when runnable, waiting when posting timing or lane routing prevents execution; Discovery may also be recovering/blocked. */
  status: string;
  strategy: { label: string; fetch: Strategy["fetch"]; read: Strategy["read"]; laneState: Strategy["laneState"] } | null;
  /** Human-readable reason (discovery/recovery rows). */
  reason: string | null;
  nextRetryAt: string | null;
  /** True when this exact queue unit already has a live worker claim. */
  inFlight: boolean;
  /** Canonical reason this row cannot run now; null when Ready or already in flight. */
  waitReason: string | null;
  /** Effective next eligibility time (posting timing plus any canonical provider-scoped wait). */
  nextEligibleAt: string | null;
}

/** Product names of the queues (Task #709): Recovery is an internal reason/state of Discovery. */
export const QUEUE_PRODUCT_NAME: Record<QueueKind, string> = {
  execution: "Execution Queue", discovery: "Discovery Queue", heavy: "Heavy Discovery Queue", retry: "Delayed Retry Queue",
};

export interface QueuePage {
  kind: QueueKind; /** Product name of the queue (see QUEUE_PRODUCT_NAME). */ name: string; rows: QueueRow[]; nextCursor: string | null; total: number; runnable: number;
  nonRunnable: { inFlight: number; providerRateLimit: number; timed: number; blocked: number; other: number }; asOf: string;
  sort: { key: SortKey; dir: SortDir } | null;
  /** Lanes/families present in this queue before the lane/family filter, for the filter controls. */
  facets: { lanes: string[]; families: string[] };
}

interface Row {
  id: number; title: string; url: string | null; sprov: string; first_seen_at: string; company: string | null; hold: string | null;
  rstatus: string | null; rprov: string | null; attempts: number | null; next_retry_at: string | null; exhausted: boolean | number | null;
  first_attempt_at: string | null; failure_class: string | null; reason: string | null; verified: number; liveness: string | null;
}

const SQL = `
  SELECT p.id, p.title, ps.canonical_url AS url, ps.provider AS sprov, ps.first_seen_at,
         COALESCE(NULLIF(c.name, ''), (SELECT f.company_name FROM posting_facts f WHERE f.posting_id = p.id AND f.company_name <> ''
                                       ORDER BY f.extracted_at DESC, f.id DESC LIMIT 1)) AS company,
         p.onboarding_hold AS hold, rr.status AS rstatus, rr.provider AS rprov, rr.attempt_count AS attempts, rr.next_retry_at,
         rr.retry_exhausted AS exhausted, rr.first_attempt_at, rr.failure_class, rr.reason,
         EXISTS (SELECT 1 FROM liveness_events le WHERE le.posting_id = p.id AND le.code IN ('retrieval_verified','revalidation_live')) AS verified,
         (SELECT jl.result FROM job_liveness jl WHERE jl.posting_id = p.id) AS liveness
    FROM retrieval_retries rr
    JOIN postings p ON p.id = rr.posting_id
    JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
    LEFT JOIN companies c ON c.id = p.company_id
   WHERE p.queue_state = 'pending' AND rr.status IN ('pending','throttled')`;

/** Discovery row state from the canonical readiness: Ready when the lane is eligible and not held, otherwise a literal Waiting (hold end when held). */
const discoveryState = (it: Item, claimed: Set<string>, nowIso: string): "blocked" | "recovering" | "ready" | "waiting" =>
  it.strategy?.group === "none" ? "blocked" : claimed.has(it.lane) ? "recovering" : it.eligible && !(it.nextEligibleAt && it.nextEligibleAt > nowIso) ? "ready" : "waiting";

const strategyLabel = (s: Strategy): string => {
  const fetch = s.fetch.method === "provider-api" ? "API" : "HTTP";
  if (s.read.method === "recipe") return `${fetch} · Recipe v${s.read.version}`;
  if (s.read.method === "builtin") return `${fetch} · Built-in`;
  return "Unknown";
};

/** Human-readable lane-state reason of a Discovery/Recovery row (in_review reads Recovering, as in the other panels). */
const LANE_REASON: Record<string, string> = {
  pending: "Unknown strategy", canary: "Strategy under validation", in_review: "Recovering", blocked: "Blocked lane", onboarded: "Strategy invalidated",
};

type Cursor = [number, string, string, number];
function decode(c: string | null | undefined): Cursor | null {
  if (!c) return null;
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    if (Array.isArray(v) && v.length === 4 && typeof v[0] === "number" && typeof v[1] === "string" && typeof v[2] === "string" && typeof v[3] === "number") return v as Cursor;
  } catch { /* fall through */ }
  throw new Error("invalid cursor");
}
const encode = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString("base64url");
const cmp = (k: Cursor, c: Cursor): number => {
  for (let i = 0; i < 4; i++) if (k[i] !== c[i]) return k[i] > c[i] ? 1 : -1;
  return 0;
};

type Item = PickCandidate & { row: Row; lane: string; strategy: Strategy | null; runnable: boolean; eligible: boolean; gateReason: "denied" | "blocked" | "provider_rate_limit" | null; inFlight: boolean; waitReason: string | null };

/**
 * The inputs every queue pass reads: the open-posting rows, the live claims, the readiness verdicts and the per-lane strategy
 * (resolved lazily, once per lane). `loadQueueInputs` builds them for ONE instant so a caller that needs several queue views of the
 * same moment (the Onboarding screen snapshot: two pages + the catalog counters) reads them once instead of once per view. It is
 * scoped to that call chain, never stored: nothing is shared across requests.
 */
export interface QueueInputs { rows: Row[]; claimed: Set<string>; readiness: Awaited<ReturnType<typeof readReadiness>>; strategyOf(lane: string): Promise<Strategy> }
export async function loadQueueInputs(db: DbDriver, nowIso: string, sharedReadiness?: Awaited<ReturnType<typeof readReadiness>>): Promise<QueueInputs> {
  const [rows, claims, readiness] = await Promise.all([
    db.query<Row>(SQL),
    listClaims(db, nowIso),
    sharedReadiness ? Promise.resolve(sharedReadiness) : readReadiness(db, nowIso),
  ]);
  const claimed = new Set(claims.filter((c) => !c.stale).map((c) => c.provider));
  const lanes = new Set(rows.map((r) => onboardingScopeOf(`https://${r.rprov ?? r.sprov}/`).provider));
  const strategies = await laneStrategies(db, [...lanes]);
  const strategyOf = async (lane: string): Promise<Strategy> => strategies.get(lane) ?? (() => { throw new Error(`missing bulk strategy for ${lane}`); })();
  return { rows, claimed, readiness, strategyOf };
}

const laterIso = (a: string | null, b: string | null): string | null => !a ? b : !b ? a : (a > b ? a : b);

/** The ONE derivation of queue membership + eligibility (shared by the paged queues and by the Lane Strategy Catalog counters, Task #787). */
async function collectItems(db: DbDriver, kind: QueueKind, nowIso: string, q: { lane?: string | null; family?: string | null }, shared?: QueueInputs): Promise<{ items: Item[]; facetLanes: Set<string>; claimed: Set<string> }> {
  const facetLanes = new Set<string>();
  const { rows, claimed, readiness, strategyOf } = shared ?? await loadQueueInputs(db, nowIso);

  const items: Item[] = [];
  for (const r of rows) {
    const lane = onboardingScopeOf(`https://${r.rprov ?? r.sprov}/`).provider;
    const filtered = (q.lane && q.lane !== lane) || (q.family && providerFamilyOf(lane) !== q.family);
    const stage = stageOf({
      hold: r.hold,
      retry: r.rstatus === null ? null : {
        status: r.rstatus as "pending" | "throttled" | "unverifiable" | "mismatch" | "expired",
        retryExhausted: r.exhausted === true || r.exhausted === 1, attemptCount: r.attempts ?? 0, nextRetryAt: r.next_retry_at,
      },
      verified: r.verified === 1, now: nowIso,
    });
    // Queue membership comes from the open retry record. Pipeline stage/hold is presentation, not a second scheduler gate.
    const queuedAt = r.rstatus === "pending" && r.next_retry_at ? r.next_retry_at : r.first_attempt_at ?? r.first_seen_at;
    if (stage === "V0") continue;
    const strategy = await strategyOf(lane);
    const routeExecution = strategy.group === "execution";
    const exhausted = r.exhausted === true || r.exhausted === 1;
    const retryLike = r.rstatus === "throttled" || (r.rstatus === "pending" && (r.attempts ?? 0) > 0);
    const postingNext = r.next_retry_at && r.next_retry_at > nowIso ? r.next_retry_at : null;
    const laneWait = readiness.waits.get(lane) ?? null;
    const gateReason = readiness.gates.get(lane) ?? null;
    const providerDelayed = gateReason === "provider_rate_limit";
    const temporallyDelayed = providerDelayed || postingNext !== null;
    // Delayed Retry is a timing projection, not a lifecycle owner. While delayed, a posting belongs nowhere else;
    // as soon as the clock/gate opens, this same derivation routes it back to Execution, Discovery or Heavy Discovery.
    const member = temporallyDelayed ? kind === "retry"
      : kind === "heavy" ? exhausted && (r.rstatus === "pending" || r.rstatus === "throttled")
      : kind === "retry" ? routeExecution && !exhausted && retryLike
      : kind === "execution" ? routeExecution && !exhausted && r.rstatus === "pending" && (r.attempts ?? 0) === 0
      : !routeExecution && !exhausted;
    if (!member) continue;
    facetLanes.add(lane);
    if (filtered) continue;
    const nextEligibleAt = laterIso(postingNext, laneWait?.until ?? null);
    const waitReason = gateReason === "provider_rate_limit" ? "Provider rate limit"
      : gateReason === "denied" ? "Denied / quarantined"
      : gateReason === "blocked" ? "Blocked lane"
      : postingNext ? ((r.rstatus === "throttled" || r.failure_class === "rate_limited" || r.reason === "http_429") ? "Rate limited" : "Retry backoff")
      : null;
    const cand: PickCandidate = { postingId: r.id, lane, group: strategy.group, stage, queuedAt, nextEligibleAt };
    const claimKey = kind === "execution" ? `posting:${r.id}` : kind === "retry" ? `retry:${r.id}` : kind === "heavy" ? `heavy:${r.id}` : lane;
    const inFlight = claimed.has(claimKey);
    const runnable = !inFlight && isWorkerRunnable(readiness, lane, nextEligibleAt, nowIso);
    items.push({ ...cand, row: r, strategy, runnable, eligible: readiness.eligible.has(lane), gateReason, inFlight, waitReason });
  }

  return { items, facetLanes, claimed };
}

/** Per-lane counters across all four canonical queues, derived from the same membership/runnable rule (no second calculation). */
export interface LaneQueueCounts {
  ready: number; inFlight: number; coolingDown: number; waiting: number; recovering: number; blocked: number;
  /** Earliest posting-level retry time represented by this row; null when it is due now. */
  nextEligibleAt: string | null;
}
export async function readLaneQueueCounts(db: DbDriver, nowIso: string, shared?: QueueInputs): Promise<Map<string, LaneQueueCounts>> {
  const out = new Map<string, LaneQueueCounts>();
  const at = (lane: string) => { let c = out.get(lane); if (!c) { c = { ready: 0, inFlight: 0, coolingDown: 0, waiting: 0, recovering: 0, blocked: 0, nextEligibleAt: null }; out.set(lane, c); } return c; };
  for (const kind of QUEUE_KINDS) {
    const { items, claimed } = await collectItems(db, kind, nowIso, {}, shared);
    for (const it of items) {
      const c = at(it.lane);
      if (it.inFlight) { c.inFlight++; continue; }
      if (kind !== "discovery") {
        if (it.runnable) c.ready++;
        else if (it.gateReason === "blocked" || it.gateReason === "denied") c.blocked++;
        else if (it.gateReason === "provider_rate_limit") {
          c.waiting++;
          if (it.nextEligibleAt && (!c.nextEligibleAt || it.nextEligibleAt < c.nextEligibleAt)) c.nextEligibleAt = it.nextEligibleAt;
        } else if (it.nextEligibleAt && it.nextEligibleAt > nowIso) {
          c.coolingDown++;
          if (!c.nextEligibleAt || it.nextEligibleAt < c.nextEligibleAt) c.nextEligibleAt = it.nextEligibleAt;
        } else c.waiting++;
      } else {
        const st = discoveryState(it, claimed, nowIso);
        if (st === "blocked") c.blocked++;
        else if (st === "recovering") c.recovering++;
        else if (st === "ready") c.ready++;
        else { c.waiting++; if (it.nextEligibleAt && it.nextEligibleAt > nowIso && (!c.nextEligibleAt || it.nextEligibleAt < c.nextEligibleAt)) c.nextEligibleAt = it.nextEligibleAt; }
      }
    }
  }
  return out;
}

export async function readQueue(db: DbDriver, kind: QueueKind, nowIso: string, q: QueueQuery = {}, shared?: QueueInputs): Promise<QueuePage> {
  const limit = Math.max(1, Math.min(Math.trunc(q.limit ?? DEFAULT_PAGE) || DEFAULT_PAGE, MAX_PAGE));
  const cursor = decode(q.cursor);
  if (q.sort && !(SORT_KEYS as readonly string[]).includes(q.sort)) throw new Error("invalid sort");
  if (q.dir && q.dir !== "asc" && q.dir !== "desc") throw new Error("invalid sort");
  const sort = q.sort ? { key: q.sort as SortKey, dir: (q.dir === "desc" ? "desc" : "asc") as SortDir } : null;
  const { items, facetLanes, claimed } = await collectItems(db, kind, nowIso, q, shared);
  // all four queues: canonical pickOrder; the sort tuple is the keyset.
  // Runnable first by the canonical owner's verdict (not isRunnable alone), each part in the pool's pickOrder.
  const ordered: Item[] = [...pickOrder(items.filter((i) => i.runnable), { now: nowIso }), ...pickOrder(items.filter((i) => !i.runnable), { now: nowIso })];
  const canonicalKey = (i: Item): Cursor => [i.runnable ? 0 : 1, i.queuedAt, i.lane, i.postingId];
  const sortValue = (i: Item): string => sort!.key === "age" ? i.queuedAt : sort!.key === "company" ? (i.row.company ?? i.lane).toLowerCase()
    : sort!.key === "role" ? i.row.title.toLowerCase() : i.lane;
  const keyOf = (i: Item): Cursor => (sort ? [0, sortValue(i), "", i.postingId] : canonicalKey(i));

  // Canonical position is assigned before any user sort so it never lies about the pool's pick order.
  const positions = new Map<number, number>();
  let n = 0;
  for (const it of ordered) { if (it.runnable) n++; positions.set(it.postingId, n); }
  let seq = ordered;
  if (sort) {
    const sign = sort.dir === "desc" ? -1 : 1;
    seq = [...ordered].sort((a, b) => sign * cmp(keyOf(a), keyOf(b)));
  }

  const out: QueueRow[] = [];
  let hasMore = false;
  for (const it of seq) {
    const runnable = it.runnable;
    const position = positions.get(it.postingId)!;
    if (cursor && !((sort?.dir === "desc" ? -1 : 1) * cmp(keyOf(it), cursor) > 0)) continue;
    if (out.length === limit) { hasMore = true; break; }
    const r = it.row;
    const cooling = it.nextEligibleAt && it.nextEligibleAt > nowIso;
    const status = it.inFlight ? "running" : kind === "discovery" ? discoveryState(it, claimed, nowIso)
      : cooling || !runnable ? "waiting" : "ready";
    out.push({
      position: runnable ? position : null,
      postingId: r.id, url: r.url, company: r.company, identity: { family: providerFamilyOf(it.lane), lane: it.lane },
      role: r.title, source: r.sprov, queuedAt: it.queuedAt,
      ageSeconds: Math.max(0, Math.floor((Date.parse(nowIso) - Date.parse(it.queuedAt)) / 1000)),
      stage: it.stage, stageLabel: STAGE_LABEL[it.stage], runnable, status,
      strategy: kind === "heavy" ? null : it.strategy ? { label: strategyLabel(it.strategy), fetch: it.strategy.fetch, read: it.strategy.read, laneState: it.strategy.laneState } : null,
      reason: kind === "discovery" ? [LANE_REASON[it.strategy?.group === "none" ? "blocked" : it.strategy?.laneState ?? "pending"] ?? "Unknown strategy", r.failure_class, r.reason].filter(Boolean).join(" · ") : null,
      nextRetryAt: r.next_retry_at, inFlight: it.inFlight,
      waitReason: runnable || it.inFlight ? null : (it.waitReason ?? (status === "blocked" ? "Blocked lane" : status === "recovering" ? "Discovery in progress" : kind === "discovery" ? (LANE_REASON[it.strategy?.group === "none" ? "blocked" : it.strategy?.laneState ?? "pending"] ?? "Not eligible") : "Waiting")),
      nextEligibleAt: cooling ? (it.nextEligibleAt ?? null) : null,
    });
  }
  const last = out.length ? seq.find((i) => i.postingId === out[out.length - 1].postingId) : undefined;
  const nonRunnable = { inFlight: 0, providerRateLimit: 0, timed: 0, blocked: 0, other: 0 };
  for (const it of items) {
    if (it.runnable) continue;
    if (it.inFlight) nonRunnable.inFlight++;
    else if (it.gateReason === "provider_rate_limit") nonRunnable.providerRateLimit++;
    else if (it.nextEligibleAt && it.nextEligibleAt > nowIso) nonRunnable.timed++;
    else if (it.gateReason === "blocked" || it.gateReason === "denied" || it.strategy?.group === "none") nonRunnable.blocked++;
    else nonRunnable.other++;
  }
  return {
    kind, name: QUEUE_PRODUCT_NAME[kind], rows: out, nextCursor: hasMore && last ? encode(keyOf(last)) : null,
    total: items.length, runnable: items.filter((i) => i.runnable).length, nonRunnable, asOf: nowIso, sort,
    facets: { lanes: [...facetLanes].sort(), families: [...new Set([...facetLanes].map((l) => providerFamilyOf(l)).filter((f): f is string => !!f))].sort() },
  };
}
