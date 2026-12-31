// src/lane-catalog-read.ts — Taiga SCOPE Task #787 (Story #780): the canonical Lane Strategy Catalog read model for the Onboarding page.
// COMPOSITION ONLY, no state and no second calculation: lane/lifecycle/strategy/version/history come from the Catalog owner
// (lane-strategy-catalog.ts), Ready/Waiting from the SAME derivation the queues use (onboarding-queues.ts), the current Discovery method
// from the pool workers read model, and health from lifecycle only. Posting timing stays in the queues. The lane is the row key; family is only a label.
import type { DbDriver } from "./db/driver.ts";
import { listCurrentVersions, listLanes, listUnresolvedLaneAttempts, type LaneEntry } from "./lane-strategy-catalog.ts";
import { routeLane, type Lifecycle, type Route } from "./lane-strategy-router.ts";
import { getPoolWorkers, type PoolWorkers } from "./onboarding-pool-workers.ts";
import { readLaneQueueCounts, type LaneQueueCounts, type QueueInputs } from "./onboarding-queues.ts";
import { BUILTIN_CAPABILITY_REVISION, hasBuiltInFetchCapability, providerFamilyOf } from "./onboarding-strategy.ts";

/** Approved actions per lane and why one is unavailable (the owner operations of lane-lifecycle.ts; a Blocked lane is not revalidated). */
export interface LaneAction { action: "revalidate" | "delete"; available: boolean; reason: string | null }

export interface CatalogLaneRow {
  lane: string;
  family: string | null;
  lifecycle: Lifecycle;
  route: Route;
  reason: string | null;
  lifecycleChangedAt: string;
  /** The strategy in force (set exactly when the lane is Active). */
  strategy: { kind: "builtin" | "recipe"; recipeId: number | null; version: number; label: string } | null;
  /** Live Discovery work of the lane right now (method/step of the claim), null when no Discovery worker holds it. */
  discovery: { method: string | null; step: string | null } | null;
  queue: LaneQueueCounts & { total: number };
  /** Earliest posting-level queue eligibility time; null when no queued posting is delayed. */
  nextEligibleAt: string | null;
  /** Canonical lane state from lifecycle only. */
  health: "ok" | "recovering" | "blocked";
  /** When the version in force was proven by a Discovery run. */
  lastValidatedAt: string | null;
  actions: LaneAction[];
  /** Task #893: Unresolved = a Discovery lane whose every Strategy already failed once (derived from the attempt history); null otherwise. Not Blocked. */
  unresolved: { attempts: number; lastReason: string | null; lastAt: string | null } | null;
}
export interface CatalogPage { rows: CatalogLaneRow[]; total: number; asOf: string; nextCursor?: string | null }

/** Backend-owned filter/search/sort/page of the Catalog (Task #888). Without `limit` every matching row is returned (previous behaviour). */
export interface CatalogQuery {
  lifecycle?: string; unresolved?: string; lane?: string; search?: string; family?: string; strategyKind?: string;
  sort?: string; dir?: string; limit?: number; cursor?: string;
}
export const CATALOG_SORTS = ["lane", "lifecycle", "unresolved", "health", "family", "queue"] as const;
export class CatalogQueryError extends Error {}
const MAX_PAGE = 200;

const sortKeyOf = (r: CatalogLaneRow, sort: string): string => {
  switch (sort) {
    case "lifecycle": return r.lifecycle;
    case "unresolved": return r.unresolved ? "0" : "1";
    case "health": return r.health;
    case "family": return r.family ?? "";
    case "queue": return String(r.queue.total).padStart(12, "0");
    default: return r.lane;
  }
};

const strategyLabel = (kind: "builtin" | "recipe", version: number): string => (kind === "recipe" ? `Recipe v${version}` : `Built-in v${version}`);

/**
 * `deps.workers`: a pool-workers read the caller already built for the same instant (the Onboarding screen snapshot), so one snapshot
 * computes the worker read model once; `deps.queueInputs`: the queue inputs of that same instant, likewise read once. Without it the catalog reads it itself (the standalone lane-catalog route is unchanged).
 */
export async function readLaneCatalog(db: DbDriver, nowIso: string, query: CatalogQuery = {}, deps: { workers?: PoolWorkers; queueInputs?: QueueInputs; unresolved?: Awaited<ReturnType<typeof listUnresolvedLaneAttempts>>; catalog?: Awaited<ReturnType<typeof listLanes>> } = {}): Promise<CatalogPage> {
  // Counting routes every queued lane through the Catalog owner (first encounter materializes it in Discovery), so the lanes are listed after it.
  const counts = await readLaneQueueCounts(db, nowIso, deps.queueInputs);
  const lanes = deps.catalog ?? await listLanes(db);
  const [workers, currentVersions] = await Promise.all([deps.workers ?? getPoolWorkers(db, nowIso), listCurrentVersions(db)]);
  const discoveryOf = new Map(workers.discovery.map((w) => [w.lane, w]));
  // Unresolved lanes and their attempt history for ALL Discovery/Revalidating lanes in a bounded number of reads (Task #908), by the Catalog owner.
  const unresolvedOf = deps.unresolved ?? await listUnresolvedLaneAttempts(db, (lanes as LaneEntry[]).filter((e) => e.lifecycle === "discovery" || e.lifecycle === "revalidating").map((e) => e.lane));
  const rows: CatalogLaneRow[] = [];
  for (const e of lanes as LaneEntry[]) {
    const adapterKnown = hasBuiltInFetchCapability(e.lane);
    const attempts = adapterKnown ? [] : unresolvedOf.get(e.lane) ?? [];
    const unresolved = !adapterKnown && unresolvedOf.has(e.lane);
    const current = e.currentVersionId !== null ? currentVersions.get(e.lane) ?? null : null;
    const c = counts.get(e.lane) ?? { ready: 0, inFlight: 0, coolingDown: 0, waiting: 0, recovering: 0, blocked: 0, nextEligibleAt: null };
    const nextEligibleAt = c.nextEligibleAt;
    const w = discoveryOf.get(e.lane);
    rows.push({
      lane: e.lane, family: providerFamilyOf(e.lane), lifecycle: e.lifecycle,
      route: e.lifecycle === "blocked" ? "none" : adapterKnown ? "execution" : routeLane({ lifecycle: e.lifecycle, strategyKind: e.strategyKind }),
      reason: e.reason, lifecycleChangedAt: e.lifecycleChangedAt,
      strategy: current ? { kind: current.kind, recipeId: current.recipeId, version: current.version, label: strategyLabel(current.kind, current.version) }
        : adapterKnown ? { kind: "builtin", recipeId: null, version: BUILTIN_CAPABILITY_REVISION, label: `Built-in v${BUILTIN_CAPABILITY_REVISION}` } : null,
      discovery: w ? { method: w.method, step: w.step.rung !== null && w.step.rungs !== null ? `Ladder rung ${w.step.rung}/${w.step.rungs}` : w.step.phase } : null,
      queue: { ...c, total: c.ready + c.inFlight + c.coolingDown + c.waiting + c.recovering + c.blocked },
      nextEligibleAt,
      health: e.lifecycle === "blocked" ? "blocked" : adapterKnown || e.lifecycle === "active" ? "ok" : "recovering",
      lastValidatedAt: current?.provedAt ?? null,
      actions: [
        { action: "revalidate", available: !adapterKnown && e.lifecycle !== "blocked", reason: adapterKnown ? "Versioned Adapters are validated by code/tests, not Discovery" : e.lifecycle === "blocked" ? "A blocked lane is unblocked explicitly, not revalidated" : null },
        { action: "delete", available: true, reason: null },
      ],
      unresolved: unresolved ? { attempts: attempts.length, lastReason: attempts.at(-1)?.reason ?? null, lastAt: attempts.at(-1)?.at ?? null } : null,
    });
  }
  return applyCatalogQuery(rows, nowIso, query);
}

function applyCatalogQuery(all: CatalogLaneRow[], asOf: string, q: CatalogQuery): CatalogPage {
  const sort = q.sort ?? "lane";
  if (!(CATALOG_SORTS as readonly string[]).includes(sort)) throw new CatalogQueryError("invalid sort");
  if (q.dir !== undefined && q.dir !== "asc" && q.dir !== "desc") throw new CatalogQueryError("invalid dir");
  if (q.unresolved !== undefined && q.unresolved !== "true" && q.unresolved !== "false") throw new CatalogQueryError("invalid unresolved");
  if (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > MAX_PAGE)) throw new CatalogQueryError(`limit must be an integer from 1 to ${MAX_PAGE}`);
  const dir = q.dir === "desc" ? -1 : 1;
  const needle = q.search?.trim().toLowerCase();
  let rows = all.filter((r) =>
    (!q.lifecycle || r.lifecycle === q.lifecycle) && (!q.unresolved || (q.unresolved === "true") === (r.unresolved !== null)) &&
    (!q.lane || r.lane === q.lane) && (!q.family || r.family === q.family) && (!q.strategyKind || r.strategy?.kind === q.strategyKind) &&
    (!needle || r.lane.toLowerCase().includes(needle) || (r.family ?? "").toLowerCase().includes(needle)));
  const cmp = (a: CatalogLaneRow, b: CatalogLaneRow): number => {
    const ka = sortKeyOf(a, sort), kb = sortKeyOf(b, sort);
    return (ka < kb ? -1 : ka > kb ? 1 : a.lane < b.lane ? -1 : a.lane > b.lane ? 1 : 0) * dir;
  };
  rows = [...rows].sort(cmp);
  const total = rows.length;
  if (q.cursor) {
    let c: { k: string; l: string };
    try { c = JSON.parse(Buffer.from(q.cursor, "base64url").toString("utf8")); if (typeof c.k !== "string" || typeof c.l !== "string") throw new Error(); } catch { throw new CatalogQueryError("invalid cursor"); }
    rows = rows.filter((r) => { const k = sortKeyOf(r, sort); return (k < c.k ? -1 : k > c.k ? 1 : r.lane < c.l ? -1 : r.lane > c.l ? 1 : 0) * dir > 0; });
  }
  if (q.limit === undefined) return { rows, total, asOf };
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > q.limit && last ? Buffer.from(JSON.stringify({ k: sortKeyOf(last, sort), l: last.lane })).toString("base64url") : null;
  return { rows: page, total, asOf, nextCursor };
}
