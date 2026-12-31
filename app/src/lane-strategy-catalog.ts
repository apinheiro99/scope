// persistence-role: store — owner of its tables; every statement goes through DbDriver / the caller connection
// src/lane-strategy-catalog.ts — Taiga SCOPE Task #781 (Story #780, migration v58): the Lane Strategy Catalog owner.
// THE ONLY module that writes lane_strategy_catalog / lane_strategy_history / lane_strategy_runtime (guardrail:
// tests/architecture/lane-strategy-catalog-ownership.test.ts). The lane is the key; family and board are never keys.
// Every mutation is ONE atomic unit (catalog + history + runtime).
//
// Task #782 (migration v60): lane_strategy_versions is owned here too. A lane becomes Active ONLY through promoteWithStrategy, which
// records the proven strategy as an immutable, fingerprinted version (same lane + same fingerprint = same version) in the same
// atomic unit; transition(..., 'active') is refused. Leaving Active invalidates the current version; promoting an invalidated
// fingerprint again needs a Discovery proof (run identity) that began AFTER the invalidation.
//
// Task #783: revalidateCatalogLane / deleteCatalogLane (coordinated by lane-lifecycle.ts) are authoritative lane operations, each ONE owner transaction. current_run_id is the stale-work
// fence: both clear it, so a Discovery worker already past its network boundary finishes against nothing (finishDiscoveryRun is a CAS on
// it, and a proof whose run was started before the last Revalidate, or whose history was erased by Delete, promotes nothing).
// WRITERS: recordStrategyAttemptFailed, ensureLane, transition, promoteWithStrategy, promoteOrHold, parkLane, reconcileLaneStrategy, recordBoardEvent, recordReprobeFailed, beginDiscoveryRun, finishDiscoveryRun, revalidateCatalogLane, deleteCatalogLane.
// READERS: getLane, listLanes, laneStateOf, lanesDueForReprobe, listVersions, readRevalidationCues, routeOf (the routing decision itself lives in lane-strategy-router.ts).
import { createHash } from "node:crypto";
import type { DbDriver } from "./db/driver.ts";
import { builtInCapabilityId, hasBuiltInFetchCapability, hasBuiltInReadCapability } from "./onboarding-strategy.ts";
import { specFingerprint } from "./strategy-fingerprint.ts";
import { LaneInvariantError, laneTrustState, routeLane, type LaneTrustState, type Lifecycle, type Route, type StrategyKind } from "./lane-strategy-router.ts";

export interface LaneEntry {
  lane: string;
  lifecycle: Lifecycle;
  strategyKind: StrategyKind | null;
  recipeId: number | null;
  reason: string | null;
  evidence: string | null;
  lifecycleChangedAt: string;
  currentRunId: number | null;
  runEpoch: number;
  /** The proven strategy version in force (lane_strategy_versions.id); set exactly when the lane is Active. */
  currentVersionId: number | null;
}

/** Discovery proof of a strategy: the run that proved it. Verified against the lane's recorded runs (beginDiscoveryRun). */
export interface StrategyProof { runId: number; epoch: number }

/** A fresh proof was required (the fingerprint was invalidated) and none after the invalidation was supplied. */
export class StaleProofError extends LaneInvariantError {}
/** Task #791: a recipe fingerprint with no recorded version cannot become the lane's Active strategy without a finalized, run-bound Discovery proof. */
export class UnprovenActivationError extends StaleProofError {}
/** The proof's run was revoked by Revalidate/Delete: the work is dropped, never parked or retried. */
export class RevokedProofError extends StaleProofError {}

/** Schema-owner hook used by the governed throughput migration: lane_strategy_runtime remains single-writer here. */
export async function retireLegacyLaneTimingColumns(db: DbDriver): Promise<void> {
  for (const column of [
    'interval_seconds', 'success_streak', 'throttle_count', 'last_success_at',
    'last_throttle_at', 'last_retry_after_seconds', 'next_eligible_at', 'next_slot_at',
  ] as const) {
    await db.exec(`ALTER TABLE lane_strategy_runtime DROP COLUMN IF EXISTS ${column}`);
  }
}

export interface StrategyVersion {
  id: number; lane: string; version: number; fingerprint: string; kind: StrategyKind; recipeId: number | null; specJson: string | null;
  evidence: string | null; proofRunId: number | null; proofEpoch: number | null; provedAt: string;
  status: "valid" | "invalidated"; invalidatedAt: string | null; invalidatedEpoch: number | null; invalidatedReason: string | null; createdAt: string;
}

interface Row {
  lane: string; lifecycle: Lifecycle; strategy_kind: StrategyKind | null; recipe_id: number | null; reason: string | null;
  evidence: string | null; lifecycle_changed_at: string; current_run_id: number | null; run_epoch: number | null; current_version_id: number | null;
}

const SELECT = `SELECT c.lane, c.lifecycle, c.strategy_kind, c.recipe_id, c.reason, c.evidence, c.lifecycle_changed_at,
                       r.current_run_id, r.run_epoch, c.current_version_id
                  FROM lane_strategy_catalog c LEFT JOIN lane_strategy_runtime r ON r.lane = c.lane`;

const toEntry = (r: Row): LaneEntry => ({
  lane: r.lane, lifecycle: r.lifecycle, strategyKind: r.strategy_kind, recipeId: r.recipe_id, reason: r.reason,
  evidence: r.evidence, lifecycleChangedAt: r.lifecycle_changed_at, currentRunId: r.current_run_id, runEpoch: r.run_epoch ?? 0,
  currentVersionId: r.current_version_id,
});

/** All-or-nothing unit: the shared DbDriver coordinates transactions (serialized per driver, nested as SAVEPOINT inside a caller's). */
export const atomic = <T>(db: DbDriver, fn: () => Promise<T>): Promise<T> => db.transaction(() => fn());

export async function getLane(db: DbDriver, lane: string): Promise<LaneEntry | null> {
  const rows = await db.query<Row>(`${SELECT} WHERE c.lane = ?`, [lane]);
  return rows[0] ? toEntry(rows[0]) : null;
}

export async function listLanes(db: DbDriver, lifecycle?: Lifecycle): Promise<LaneEntry[]> {
  const rows = lifecycle
    ? await db.query<Row>(`${SELECT} WHERE c.lifecycle = ? ORDER BY c.lane`, [lifecycle])
    : await db.query<Row>(`${SELECT} ORDER BY c.lane`);
  return rows.map(toEntry);
}

/** The canonical routing decision for a lane from its catalog row. First encounter: an unknown lane is materialized in Discovery by the owner (ensureLane, idempotent) before it is routed. */
const routeWithAdapter = (lane: string, e: LaneEntry | null): Route => {
  if (e?.lifecycle === "blocked") return "none";
  // Versioned code is already executable knowledge. Discovery proves learned recipes; it never re-proves a compiled/tested Adapter.
  if (hasBuiltInFetchCapability(lane)) return "execution";
  return routeLane(e ? { lifecycle: e.lifecycle, strategyKind: e.strategyKind } : null);
};

export async function routeOf(db: DbDriver, lane: string): Promise<Route> {
  const e = (await getLane(db, lane)) ?? (await ensureLane(db, lane));
  return routeWithAdapter(lane, e);
}

/** Read-model twin of routeOf: NEVER writes. */
export async function peekRouteOf(db: DbDriver, lane: string): Promise<Route> {
  return routeWithAdapter(lane, await getLane(db, lane));
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const parseEvidence = (value: unknown): Record<string, any> => {
  if (value == null) return {};
  if (typeof value === "string") {
    try { return JSON.parse(value) as Record<string, any>; } catch { return {}; }
  }
  return typeof value === "object" ? value as Record<string, any> : {};
};

/** Stable fingerprint of a strategy, scoped by lane by the (lane, fingerprint) key: canonical recipe spec (no ids/timestamps), or the built-in capability id. */
export const strategyFingerprint = (s: { kind: StrategyKind; lane: string; specJson: string | null }): string =>
  s.kind === "recipe" ? specFingerprint(s.specJson as string) : sha256(builtInCapabilityId(s.lane));

interface Effective { kind: StrategyKind; recipeId: number | null; specJson: string | null; fingerprint: string }

/** Effective lane-level strategy: an active lane recipe, else a built-in capability, else none. Never hardcoded per lane. This is existing authoritative truth, never synthesized. */
async function effectiveStrategy(db: DbDriver, lane: string): Promise<Effective | null> {
  const r = (await db.query<{ id: number; spec_json: string }>("SELECT id, spec_json FROM provider_recipes WHERE provider = ? AND board = '' AND status = 'active'", [lane]))[0];
  return effectiveOf(lane, r);
}

/** The effective-strategy rule over an already-read active lane recipe row (shared by the per-lane and the bulk reader). */
function effectiveOf(lane: string, r: { id: number; spec_json: string } | undefined): Effective | null {
  if (r) return { kind: "recipe", recipeId: r.id, specJson: r.spec_json, fingerprint: strategyFingerprint({ kind: "recipe", lane, specJson: r.spec_json }) };
  return hasBuiltInReadCapability(lane)
    ? { kind: "builtin", recipeId: null, specJson: null, fingerprint: strategyFingerprint({ kind: "builtin", lane, specJson: null }) }
    : null;
}

async function appendHistory(
  db: DbDriver, lane: string, event: string, from: Lifecycle | null, to: Lifecycle,
  strategy: { kind: StrategyKind; recipeId: number | null } | null, reason: string | null, evidence: string | null, at: string,
): Promise<void> {
  let historyEvidence = evidence;
  if (historyEvidence !== null) {
    try { JSON.parse(historyEvidence); }
    catch { historyEvidence = JSON.stringify({ detail: historyEvidence }); }
  }
  await db.query(
    `INSERT INTO lane_strategy_history (lane, seq, event, from_lifecycle, to_lifecycle, strategy_kind, recipe_id, reason, evidence, at)
     VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM lane_strategy_history WHERE lane = ?), ?, ?, ?, ?, ?, ?, ?, ?)`,
    [lane, lane, event, from, to, strategy?.kind ?? null, strategy?.recipeId ?? null, reason, historyEvidence, at],
  );
}

/** Creates an unknown lane in Discovery (idempotent). Returns the entry, created or existing. */
export async function ensureLane(db: DbDriver, lane: string, now: string = new Date().toISOString()): Promise<LaneEntry> {
  if (!lane) throw new LaneInvariantError("lane key must be non-empty");
  await db.transaction(async (tx) => {
    const inserted = await tx.query<{ lane: string }>(
      `INSERT INTO lane_strategy_catalog (lane, lifecycle, reason, lifecycle_changed_at, created_at, updated_at)
       VALUES (?, 'discovery', 'lane_created', ?, ?, ?) ON CONFLICT(lane) DO NOTHING RETURNING lane`,
      [lane, now, now, now],
    );
    if (inserted.length === 0) return;
    await tx.exec("INSERT INTO lane_strategy_runtime (lane, updated_at) VALUES (?, ?) ON CONFLICT(lane) DO NOTHING", [lane, now]);
    await tx.exec(
      `INSERT INTO lane_strategy_history (lane, seq, event, from_lifecycle, to_lifecycle, strategy_kind, recipe_id, reason, evidence, at)
       VALUES (?, 1, 'lane_created', NULL, 'discovery', NULL, NULL, 'lane_created', NULL, ?)`,
      [lane, now],
    );
  });
  return (await getLane(db, lane))!;
}

// Lane timing is posting-owned after the throughput redesign; the Catalog keeps only strategy/lifecycle runtime.

export interface TransitionDetail { reason?: string | null; evidence?: string | null; now?: string; expectFrom?: Lifecycle; proof?: StrategyProof }

const toVersion = (r: Record<string, unknown>): StrategyVersion => ({
  id: r.id as number, lane: r.lane as string, version: r.version as number, fingerprint: r.fingerprint as string, kind: r.kind as StrategyKind,
  recipeId: r.recipe_id as number | null, specJson: r.spec_json as string | null, evidence: r.evidence as string | null,
  proofRunId: r.proof_run_id as number | null, proofEpoch: r.proof_epoch as number | null, provedAt: r.proved_at as string,
  status: r.status as "valid" | "invalidated", invalidatedAt: r.invalidated_at as string | null, invalidatedEpoch: r.invalidated_epoch as number | null,
  invalidatedReason: r.invalidated_reason as string | null, createdAt: r.created_at as string,
});

/** Every strategy version the lane ever had, oldest first. History survives Revalidate; Delete semantics belong to #783. */
export async function listVersions(db: DbDriver, lane: string): Promise<StrategyVersion[]> {
  return (await db.query<Record<string, unknown>>("SELECT * FROM lane_strategy_versions WHERE lane = ? ORDER BY version", [lane])).map(toVersion);
}

/** The strategy version in force of every lane that has one, in ONE query (read-only), keyed by lane. */
export async function listCurrentVersions(db: DbDriver): Promise<Map<string, StrategyVersion>> {
  const rows = await db.query<Record<string, unknown>>(
    "SELECT v.* FROM lane_strategy_versions v JOIN lane_strategy_catalog c ON c.lane = v.lane AND c.current_version_id = v.id");
  return new Map(rows.map((r) => { const v = toVersion(r); return [v.lane, v]; }));
}

/** Revalidation cues of every lane (read-only): how many times it was revalidated and when last. Counts the owner's own lane_revalidated events. */
export async function readRevalidationCues(db: DbDriver): Promise<Map<string, { count: number; lastAt: string | null }>> {
  const rows = await db.query<{ lane: string; n: number; last: string | null }>(
    "SELECT lane, COUNT(*) AS n, MAX(at) AS last FROM lane_strategy_history WHERE event = 'lane_revalidated' GROUP BY lane");
  return new Map(rows.map((r) => [r.lane, { count: Number(r.n), lastAt: r.last }]));
}

/**
 * Moves a lane to a NON-active lifecycle (creating it in Discovery first when unknown). Becoming Active is refused here: only
 * promoteWithStrategy records the proven strategy version with the move. Leaving Active invalidates the current version.
 * The lifecycle is re-read inside the unit; `expectFrom` makes the move conditional (TOCTOU).
 */
export async function transition(db: DbDriver, lane: string, to: Lifecycle, detail: TransitionDetail = {}): Promise<LaneEntry> {
  if (to === "active") throw new LaneInvariantError(`lane ${lane}: a lane becomes active only through promoteWithStrategy`);
  const now = detail.now ?? new Date().toISOString();
  return atomic(db, async () => {
    const cur = await ensureLane(db, lane, now);
    if (detail.expectFrom && cur.lifecycle !== detail.expectFrom) {
      throw new LaneInvariantError(`lane ${lane}: expected ${detail.expectFrom}, found ${cur.lifecycle}`);
    }
    if (cur.lifecycle === to) return cur;
    if (cur.lifecycle === "active" && cur.currentVersionId !== null) await invalidateVersion(db, lane, cur.currentVersionId, cur.runEpoch, detail.reason ?? `left_active:${to}`, now);
    await db.query(
      `UPDATE lane_strategy_catalog
          SET lifecycle = ?, strategy_kind = NULL, recipe_id = NULL, current_version_id = NULL, reason = ?, evidence = ?, lifecycle_changed_at = ?, updated_at = ?
        WHERE lane = ? AND lifecycle = ?`,
      [to, detail.reason ?? null, detail.evidence ?? null, now, now, lane, cur.lifecycle],
    );
    await appendHistory(db, lane, "lifecycle_changed", cur.lifecycle, to, null, detail.reason ?? null, detail.evidence ?? null, now);
    return (await getLane(db, lane))!;
  });
}

/** Marks a version invalidated (convenience mirror) and records the event in the append-only history. Called only when a lane leaves Active. */
async function invalidateVersion(db: DbDriver, lane: string, versionId: number, epoch: number, reason: string, now: string): Promise<void> {
  await db.query(
    "UPDATE lane_strategy_versions SET status = 'invalidated', invalidated_at = ?, invalidated_epoch = ?, invalidated_reason = ? WHERE id = ? AND lane = ? AND status = 'valid'",
    [now, epoch, reason, versionId, lane],
  );
  const v = (await db.query<{ version: number; fingerprint: string }>("SELECT version, fingerprint FROM lane_strategy_versions WHERE id = ?", [versionId]))[0];
  await appendHistory(db, lane, "strategy_version_invalidated", "active", "active", null, reason, JSON.stringify({ version: v?.version, fingerprint: v?.fingerprint, epoch }), now);
}

/** The proof must name a Discovery run the lane started AFTER the invalidation (epoch strictly greater than the one in force then), finalized as proved for this fingerprint. */
async function assertFreshProof(db: DbDriver, lane: string, v: StrategyVersion, proof: StrategyProof | undefined): Promise<void> {
  if (!proof) throw new StaleProofError(`lane ${lane}: strategy version ${v.version} was invalidated; promoting it again needs fresh Discovery proof`);
  if (v.invalidatedEpoch !== null && proof.epoch <= v.invalidatedEpoch) throw new StaleProofError(`lane ${lane}: the proof (epoch ${proof.epoch}) does not postdate the invalidation (epoch ${v.invalidatedEpoch})`);
  const started = await db.query(
    "SELECT 1 FROM lane_strategy_history WHERE lane = ? AND event = 'discovery_run_started' AND evidence = ?",
    [lane, JSON.stringify({ runId: proof.runId, epoch: proof.epoch })],
  );
  if (started.length === 0) throw new StaleProofError(`lane ${lane}: the proof names a run (${proof.runId}/${proof.epoch}) this lane never started`);
  // A started run is not proof: it must have been finalized as proved, and that finalization must have recorded THIS fingerprint.
  const finished = (await db.query<{ evidence: unknown }>(
    "SELECT evidence FROM lane_strategy_history WHERE lane = ? AND event = 'discovery_run_finished'",
    [lane],
  )).map((r) => parseEvidence(r.evidence)).filter((e) => Number(e.runId) === proof.runId && Number(e.epoch) === proof.epoch);
  if (finished.length === 0) throw new StaleProofError(`lane ${lane}: the run ${proof.runId}/${proof.epoch} was started but never finalized; a started run is not proof`);
  const proved = finished.filter((e) => e.outcome === "proved") as { outcome?: string; fingerprint?: string | null }[];
  if (proved.length === 0) throw new StaleProofError(`lane ${lane}: the run ${proof.runId}/${proof.epoch} finished without proving a strategy`);
  if (!proved.some((e) => e.fingerprint === v.fingerprint)) throw new StaleProofError(`lane ${lane}: the run ${proof.runId}/${proof.epoch} did not prove strategy version ${v.version} (fingerprint mismatch)`);
}

/**
 * A proof is live unless Revalidate/Delete revoked its run: its discovery_run_started event is gone (Delete erases history, or the lane
 * never started it) or a lane_revalidated event was recorded after it. Run identity, not time or a counter, is the fence.
 */
export async function proofIsLive(db: DbDriver, lane: string, proof: StrategyProof): Promise<boolean> {
  const started = (await db.query<{ seq: number }>(
    "SELECT seq FROM lane_strategy_history WHERE lane = ? AND event = 'discovery_run_started' AND evidence = ? ORDER BY seq DESC LIMIT 1",
    [lane, JSON.stringify({ runId: proof.runId, epoch: proof.epoch })]))[0];
  if (!started) return false;
  const revoked = (await db.query<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM lane_strategy_history WHERE lane = ? AND event = 'lane_revalidated'", [lane]))[0]?.seq;
  return revoked == null || revoked < started.seq;
}

/**
 * Revalidate, Catalog part (Task #783; the multi-owner operation is lane-lifecycle.ts): the lane stops being routable to Execution at once. In ONE owner transaction: the current strategy version is
 * invalidated (history survives), the lifecycle becomes Revalidating, current_run_id is cleared (the stale-work fence: an in-flight
 * Discovery finisher affects zero rows), the lane's Discovery claim is revoked, a running Discovery checkpoint is invalidated, the
 * and one lane_revalidated event is appended (count = how many times the lane was revalidated;
 * no case workflow). Execution already in flight is never killed; it has no promotion authority. A Blocked lane is refused.
 */
export async function revalidateCatalogLane(db: DbDriver, lane: string, detail: { reason?: string; now?: string } = {}): Promise<LaneEntry> {
  const now = detail.now ?? new Date().toISOString();
  const reason = detail.reason ?? "revalidate";
  // A versioned Adapter is validated by code/tests. Revalidate is a learned-Strategy operation and must never demote compiled knowledge into Discovery.
  if (hasBuiltInFetchCapability(lane)) return promoteWithStrategy(db, lane, { reason: `adapter_authority:${reason}`, now });
  return atomic(db, async () => {
    const cur = await ensureLane(db, lane, now);
    if (cur.lifecycle === "blocked") throw new LaneInvariantError(`lane ${lane}: a blocked lane is unblocked explicitly, not revalidated`);
    if (cur.lifecycle === "active" && cur.currentVersionId !== null) await invalidateVersion(db, lane, cur.currentVersionId, cur.runEpoch, reason, now);
    await db.query(
      `UPDATE lane_strategy_catalog
          SET lifecycle = 'revalidating', strategy_kind = NULL, recipe_id = NULL, current_version_id = NULL, reason = ?, evidence = NULL,
              lifecycle_changed_at = CASE WHEN lifecycle = 'revalidating' THEN lifecycle_changed_at ELSE ? END, updated_at = ?
        WHERE lane = ?`, [reason, now, now, lane]);
    await db.query("UPDATE lane_strategy_runtime SET current_run_id = NULL, failure_streak = 0, updated_at = ? WHERE lane = ?", [now, lane]);
    const count = Number((await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM lane_strategy_history WHERE lane = ? AND event = 'lane_revalidated'", [lane]))[0].n) + 1;
    await appendHistory(db, lane, "lane_revalidated", cur.lifecycle, "revalidating", null, reason, JSON.stringify({ count, revokedRunId: cur.currentRunId }), now);
    return (await getLane(db, lane))!;
  });
}

/** Task #892 (ADR-0079): consecutive non-conclusive failures under the same effective Strategy that invalidate it (PO-fixed threshold). */
export const STRATEGY_FAILURE_LIMIT = 10;

/**
 * Records one retrieval attempt of a lane. A success resets the streak; a non-conclusive, non-rate-limited failure of an ACTIVE lane increments it, and the
 * STRATEGY_FAILURE_LIMIT-th consecutive one invalidates the current Strategy through revalidateCatalogLane (the lane returns to Discovery). Rate limits,
 * proven expiry and identity mismatch are never passed here. Returns true when the Strategy was invalidated.
 */
export async function recordLaneAttempt(db: DbDriver, lane: string, outcome: "success" | "failure", now: string = new Date().toISOString()): Promise<boolean> {
  // Adapter health is request/posting evidence, not Strategy discovery state. A compiled Adapter is not forgotten after transient failures.
  if (hasBuiltInFetchCapability(lane)) return false;
  if (outcome === "success") {
    await db.query("UPDATE lane_strategy_runtime SET failure_streak = 0 WHERE lane = ? AND failure_streak <> 0", [lane]);
    return false;
  }
  const row = (await db.query<{ n: number }>(
    `UPDATE lane_strategy_runtime SET failure_streak = failure_streak + 1, updated_at = ?
      WHERE lane = ? AND EXISTS (SELECT 1 FROM lane_strategy_catalog c WHERE c.lane = lane_strategy_runtime.lane AND c.lifecycle = 'active')
      RETURNING failure_streak AS n`, [now, lane]))[0];
  if (!row || row.n < STRATEGY_FAILURE_LIMIT) return false;
  await revalidateCatalogLane(db, lane, { reason: `strategy_failed:${STRATEGY_FAILURE_LIMIT}_consecutive`, now });
  return true;
}

/**
 * Delete, Catalog part (Task #783; the multi-owner operation is lane-lifecycle.ts): removes the catalog row and, by cascade, its
 * history, runtime and versions. Any in-flight Discovery finisher then finds no lane, so it affects nothing. False for an unknown lane.
 */
export async function deleteCatalogLane(db: DbDriver, lane: string): Promise<boolean> {
  return atomic(db, async () => {
    if (!(await getLane(db, lane))) return false;
    await db.query("DELETE FROM lane_strategy_catalog WHERE lane = ?", [lane]); // history, runtime and versions go with it (ON DELETE CASCADE)
    return true;
  });
}

/**
 * THE way a lane becomes Active. In ONE atomic unit: resolves the lane's authoritative strategy (an active lane recipe or the
 * built-in capability; never supplied or synthesized by the caller), fingerprints it, records or reuses its immutable version, points
 * the catalog at it, moves the lane to Active and appends history. The same fingerprint is always the same version number; an
 * invalidated fingerprint is reactivated only with fresh proof (StaleProofError otherwise), so Revalidate cannot loop.
 */
export async function promoteWithStrategy(db: DbDriver, lane: string, detail: TransitionDetail = {}): Promise<LaneEntry> {
  const now = detail.now ?? new Date().toISOString();
  return atomic(db, async () => {
    if (detail.proof && !(await proofIsLive(db, lane, detail.proof))) throw new RevokedProofError(`lane ${lane}: the proof run ${detail.proof.runId}/${detail.proof.epoch} was revoked by Revalidate/Delete`);
    const cur = await ensureLane(db, lane, now);
    if (detail.expectFrom && cur.lifecycle !== detail.expectFrom) throw new LaneInvariantError(`lane ${lane}: expected ${detail.expectFrom}, found ${cur.lifecycle}`);
    if (cur.lifecycle === "blocked") throw new LaneInvariantError(`lane ${lane}: a blocked lane cannot be promoted`);
    const strategy = await effectiveStrategy(db, lane);
    if (!strategy) throw new LaneInvariantError(`lane ${lane}: cannot become active without a usable strategy`);
    const existing = (await db.query<Record<string, unknown>>("SELECT * FROM lane_strategy_versions WHERE lane = ? AND fingerprint = ?", [lane, strategy.fingerprint]))[0];
    // Task #791: the ONLY way a recipe fingerprint becomes the lane's Active strategy is a finalized run-bound proof OF THAT fingerprint.
    // A fingerprint already recorded as a version keeps its own rules (fresh proof below).
    if (strategy.kind === "recipe" && !existing) {
      if (detail.proof) {
        const run = (await db.query<{ strategy_fingerprint: string | null }>("SELECT strategy_fingerprint FROM lane_discovery_runs WHERE id = ? AND provider = ?", [detail.proof.runId, lane]))[0];
        if (run?.strategy_fingerprint !== strategy.fingerprint) throw new UnprovenActivationError(`lane ${lane}: the proof run ${detail.proof.runId} did not prove this strategy fingerprint`);
      } else {
        throw new UnprovenActivationError(`lane ${lane}: a new recipe strategy needs a Discovery run proof`);
      }
    }
    let versionId: number;
    let event = existing ? "strategy_version_selected" : "strategy_version_recorded";
    if (!existing) {
      const n = (await db.query<{ n: number }>("SELECT COALESCE(MAX(version), 0) + 1 AS n FROM lane_strategy_versions WHERE lane = ?", [lane]))[0].n;
      const ins = await db.query<{ id: number }>(
        `INSERT INTO lane_strategy_versions (lane, version, fingerprint, kind, recipe_id, spec_json, evidence, proof_run_id, proof_epoch, proved_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [lane, n, strategy.fingerprint, strategy.kind, strategy.recipeId, strategy.specJson, detail.evidence ?? null, detail.proof?.runId ?? null, detail.proof?.epoch ?? null, now, now],
      );
      versionId = ins[0].id;
    } else {
      const v = toVersion(existing);
      versionId = v.id;
      if (v.status === "invalidated") {
        await assertFreshProof(db, lane, v, detail.proof);
        await db.query(
          "UPDATE lane_strategy_versions SET status = 'valid', proof_run_id = ?, proof_epoch = ?, proved_at = ? WHERE id = ? AND lane = ?",
          [detail.proof!.runId, detail.proof!.epoch, now, v.id, lane],
        );
        event = "strategy_version_reactivated";
      }
    }
    // "valid" means "current": a version that stops being current (superseded by another strategy) is invalidated like any other
    // exit, so an older fingerprint can become effective again only with fresh proof.
    if (cur.lifecycle === "active" && cur.currentVersionId !== null && cur.currentVersionId !== versionId) {
      await invalidateVersion(db, lane, cur.currentVersionId, cur.runEpoch, "superseded", now);
    }
    const ver = (await db.query<{ version: number }>("SELECT version FROM lane_strategy_versions WHERE id = ?", [versionId]))[0].version;
    const same = cur.lifecycle === "active" && cur.currentVersionId === versionId;
    if (same && event === "strategy_version_selected") return cur;
    if (!same) await db.query("UPDATE lane_strategy_runtime SET failure_streak = 0, updated_at = ? WHERE lane = ?", [now, lane]);
    await db.query(
      `UPDATE lane_strategy_catalog
          SET lifecycle = 'active', strategy_kind = ?, recipe_id = ?, current_version_id = ?, reason = ?, evidence = ?, lifecycle_changed_at = ?, updated_at = ?
        WHERE lane = ?`,
      [strategy.kind, strategy.recipeId, versionId, detail.reason ?? null, detail.evidence ?? null, cur.lifecycle === "active" ? cur.lifecycleChangedAt : now, now, lane],
    );
    const evidence = JSON.stringify({ version: ver, fingerprint: strategy.fingerprint, proof: detail.proof ?? null, evidence: detail.evidence ?? null });
    await appendHistory(db, lane, event, cur.lifecycle, "active", strategy, detail.reason ?? null, evidence, now);
    if (cur.lifecycle !== "active") await appendHistory(db, lane, "lifecycle_changed", cur.lifecycle, "active", strategy, detail.reason ?? null, evidence, now);
    return (await getLane(db, lane))!;
  });
}

/**
 * Promotes the lane onto its authoritative strategy, parking it instead of looping when the promotion cannot be proven: a revoked
 * run drops the work, an unproven or stale fingerprint holds the lane in Discovery/Revalidating, and a lane that claims trust it
 * cannot show (no usable strategy) is Revalidating. Never guesses a strategy.
 */
export async function promoteOrHold(db: DbDriver, lane: string, detail: TransitionDetail = {}): Promise<LaneEntry | null> {
  if (detail.proof && !(await proofIsLive(db, lane, detail.proof))) return getLane(db, lane); // revoked run: its late write affects zero rows (a deleted lane stays deleted)
  if (!(await effectiveStrategy(db, lane))) return transition(db, lane, "revalidating", { ...detail, reason: detail.reason ?? "no_usable_strategy" });
  try {
    return await promoteWithStrategy(db, lane, detail);
  } catch (e) {
    if (e instanceof RevokedProofError) return getLane(db, lane);
    if (!(e instanceof StaleProofError)) throw e;
    if (e instanceof UnprovenActivationError) return transition(db, lane, (await getLane(db, lane))?.lifecycle === "revalidating" ? "revalidating" : "discovery", { ...detail, reason: "activation_held_no_discovery_proof", evidence: String((e as Error).message) });
    return transition(db, lane, "revalidating", { ...detail, reason: "promotion_held_no_fresh_proof", evidence: String((e as Error).message) });
  }
}

/**
 * Recovery parking (a Discovery run stopped, a downgrade, or an external dependency probed green): the lane keeps an active lane recipe, else
 * a previously-trusted (Active/Revalidating) lane is Revalidating while Discovery re-proves it, and a never-trusted or Blocked lane is Discovery.
 */
export async function parkLane(db: DbDriver, lane: string, detail: TransitionDetail = {}): Promise<LaneEntry | null> {
  return atomic(db, async () => {
    const strategy = await effectiveStrategy(db, lane);
    // Any reusable strategy remains authoritative while it exists. In particular, a compiled Adapter cannot be parked into Discovery by posting/board failures.
    if (strategy) return promoteOrHold(db, lane, detail);
    const cur = await getLane(db, lane);
    return transition(db, lane, cur?.lifecycle === "revalidating" || cur?.lifecycle === "active" ? "revalidating" : "discovery", detail);
  });
}

/**
 * Re-derives the lane lifecycle from the Catalog row and the effective strategy, in one atomic unit. Called by the production
 * writers of the strategy source (provider-recipe-store promote/retire/rollback) so a recipe change reaches the catalog the moment
 * it happens (a lane recipe makes a non-blocked lane active; retiring it removes the strategy). Blocked lanes are never touched.
 */
export async function reconcileLaneStrategy(db: DbDriver, lane: string, detail: { reason?: string; now?: string; proof?: StrategyProof } = {}): Promise<LaneEntry> {
  return atomic(db, async () => {
    if (detail.proof && !(await proofIsLive(db, lane, detail.proof))) return (await getLane(db, lane)) ?? (await ensureLane(db, lane, detail.now));
    const cur = (await getLane(db, lane)) ?? (await ensureLane(db, lane, detail.now));
    if (cur.lifecycle === "blocked") return cur;
    const strategy = await effectiveStrategy(db, lane);
    const d = { reason: detail.reason ?? "strategy_changed", now: detail.now, proof: detail.proof };
    if (strategy) return (await promoteOrHold(db, lane, d)) ?? cur;
    if (cur.lifecycle === "active") return transition(db, lane, "revalidating", d); // the lane lost the strategy its trust rested on
    return cur;
  });
}

/** The derived trust vocabulary of a lane (presentation only, never a routing input). A lane the Catalog does not know is pending. */
export async function laneStateOf(db: DbDriver, lane: string): Promise<LaneTrustState> {
  const e = await getLane(db, lane);
  if (e?.lifecycle === "blocked") return "blocked";
  if (hasBuiltInFetchCapability(lane)) return "onboarded";
  return e ? laneTrustState(e.lifecycle, e.currentRunId !== null) : "pending";
}

/** Subordinate board evidence is recorded in the lane's history only (Q2): a board never routes. Called by the board evidence owner. */
export async function recordBoardEvent(
  db: DbDriver, lane: string, board: string, state: string, detail: { reason?: string | null; evidence?: string | null; now?: string } = {},
): Promise<void> {
  const now = detail.now ?? new Date().toISOString();
  const e = await ensureLane(db, lane, now);
  await appendHistory(db, lane, "board_state", e.lifecycle, e.lifecycle, null, detail.reason ?? null, JSON.stringify({ board, state, evidence: detail.evidence ?? null }), now);
}

/** Block reason of a site that keeps refusing automated reading (site-refusal-breaker.ts). */
export const SITE_REFUSES_ACCESS = "site_refuses_access";

/** Blocked lanes due a re-probe: an external dependency or a refusing site, with no block/probe event after `cutoffIso`. */
export async function lanesDueForReprobe(db: DbDriver, cutoffIso: string): Promise<LaneEntry[]> {
  const due = new Set((await db.query<{ lane: string }>(
    `SELECT c.lane FROM lane_strategy_catalog c
      WHERE c.lifecycle = 'blocked' AND c.reason IN ('external_dependency', ?)
        AND GREATEST(c.lifecycle_changed_at, COALESCE((SELECT MAX(h.at::timestamptz) FROM lane_strategy_history h WHERE h.lane = c.lane AND h.event = 'reprobe_failed'), '-infinity'::timestamptz)) <= ?`, [SITE_REFUSES_ACCESS, cutoffIso])).map((r) => r.lane));
  return (await listLanes(db, "blocked")).filter((e) => due.has(e.lane));
}

/** A failed re-probe of a blocked lane restarts its probe cadence; the lane stays Blocked. */
export async function recordReprobeFailed(db: DbDriver, lane: string, now: string = new Date().toISOString()): Promise<void> {
  const e = await getLane(db, lane);
  if (!e) return;
  await appendHistory(db, lane, "reprobe_failed", e.lifecycle, e.lifecycle, null, e.reason, null, now);
}

/** Opens a Discovery run for the lane: bumps the fencing epoch and records the current run identity. */
export async function beginDiscoveryRun(db: DbDriver, lane: string, runId: number, now: string = new Date().toISOString()): Promise<{ runId: number; epoch: number }> {
  return atomic(db, async () => {
    await ensureLane(db, lane, now);
    await db.query("UPDATE lane_strategy_runtime SET current_run_id = ?, run_epoch = run_epoch + 1, updated_at = ? WHERE lane = ?", [runId, now, lane]);
    const e = (await getLane(db, lane))!;
    await appendHistory(db, lane, "discovery_run_started", e.lifecycle, e.lifecycle, null, null, JSON.stringify({ runId, epoch: e.runEpoch }), now);
    return { runId, epoch: e.runEpoch };
  });
}

export type FinishResult = { applied: true; proved: boolean; fingerprint: string | null; reason: string | null } | { applied: false; reason: "stale_run" | "stale_epoch" | "no_current_run" };

/**
 * What a finished clean ladder proved. A run that attempted a submitted Strategy (its fingerprint is recorded on the run when it started) proves
 * exactly that Strategy, and only while it is still in the lane's Strategy history. A run without one proves the lane's existing authoritative
 * strategy (active lane recipe or built-in capability). Nothing is ever inferred from posting verdicts.
 */
async function provenStrategy(db: DbDriver, lane: string, runId: number): Promise<{ fingerprint: string | null; reason: string | null }> {
  const run = (await db.query<{ strategy_fingerprint: string | null }>("SELECT strategy_fingerprint FROM lane_discovery_runs WHERE id = ? AND provider = ?", [runId, lane]))[0];
  if (!run?.strategy_fingerprint) {
    const fp = (await effectiveStrategy(db, lane))?.fingerprint ?? null;
    return { fingerprint: fp, reason: fp ? null : "no_reusable_strategy" };
  }
  const ok = (await submittedStrategies(db, lane)).some((x) => x.fingerprint === run.strategy_fingerprint);
  return { fingerprint: ok ? run.strategy_fingerprint : null, reason: ok ? null : "strategy_mismatch" };
}

/**
 * Closes the run only if (runId, epoch) is still the lane's current identity; a stale finish is rejected, never applied.
 * outcome 'proved' finalizes a SUCCESSFUL Discovery proof and records the fingerprint of the strategy the run proved (see
 * provenStrategy); this is the only evidence promoteWithStrategy accepts to reactivate an invalidated fingerprint. A clean run with
 * nothing reusable to prove is finalized unproved with reason no_reusable_strategy. Call it BEFORE the promotion.
 */
export async function finishDiscoveryRun(db: DbDriver, lane: string, token: { runId: number; epoch: number }, now: string = new Date().toISOString(), outcome: "proved" | "unproved" = "unproved"): Promise<FinishResult> {
  return atomic(db, async () => {
    const e = await getLane(db, lane);
    if (!e || e.currentRunId === null) return { applied: false, reason: "no_current_run" } as const;
    if (e.currentRunId !== token.runId) return { applied: false, reason: "stale_run" } as const;
    if (e.runEpoch !== token.epoch) return { applied: false, reason: "stale_epoch" } as const;
    await db.query("UPDATE lane_strategy_runtime SET current_run_id = NULL, updated_at = ? WHERE lane = ? AND current_run_id = ? AND run_epoch = ?", [now, lane, token.runId, token.epoch]);
    const p = outcome === "proved" ? await provenStrategy(db, lane, token.runId) : { fingerprint: null, reason: null };
    // The attempted fingerprint is audit identity, kept whatever the outcome; only outcome === "proved" (decided by provenStrategy) is proof.
    const attempted = p.fingerprint ?? (await db.query<{ fp: string | null }>("SELECT strategy_fingerprint AS fp FROM lane_discovery_runs WHERE id = ? AND provider = ?", [token.runId, lane]))[0]?.fp ?? null;
    await appendHistory(db, lane, "discovery_run_finished", e.lifecycle, e.lifecycle, null, p.reason, JSON.stringify({ ...token, outcome: p.fingerprint ? "proved" : "unproved", fingerprint: attempted }), now);
    return { applied: true, proved: p.fingerprint !== null, fingerprint: p.fingerprint, reason: p.reason } as const;
  });
}

// --- Strategy attempt history (Task #893, ADR-0079) -----------------------------------------------------------------------------
// The attempt history is lane_strategy_history itself: a failed attempt is ONE 'strategy_attempt_failed' row keyed by the attempted
// strategy's fingerprint. Nothing is counted or indexed elsewhere: "already failed", the latest attempt and "unresolved" are derived by SQL.
// A governed Revalidate (lane_revalidated) starts a new cycle: only failures after the last one count.

/** Identity of "the lane has no usable strategy at all" (no active recipe, no built-in): the attempt of a lane with nothing to prove. */
export const noStrategyFingerprint = (lane: string): string => sha256(`none:${lane}`);

/** Fingerprints of the strategies already attempted and failed in the lane's current cycle. */
export async function failedStrategyFingerprints(db: DbDriver, lane: string): Promise<Set<string>> {
  const rows = await db.query<{ evidence: unknown }>(
    `SELECT evidence FROM lane_strategy_history
      WHERE lane = ? AND event = 'strategy_attempt_failed'
        AND seq > COALESCE((SELECT MAX(seq) FROM lane_strategy_history WHERE lane = ? AND event = 'lane_revalidated'), 0)`, [lane, lane]);
  return new Set(rows.map((r) => parseEvidence(r.evidence).fingerprint).filter((f): f is string => typeof f === "string" && f.length > 0));
}

export interface NextStrategy { kind: StrategyKind | null; recipeId: number | null; fingerprint: string; /** The declarative spec of a submitted Strategy (JSON); absent for the base strategy. */ specJson?: string }

/** Submitted Strategies of the lane's current cycle, newest first (a Revalidate starts a new cycle). */
export async function submittedStrategies(db: DbDriver, lane: string): Promise<{ fingerprint: string; specJson: string }[]> {
  const rows = await db.query<{ evidence: unknown }>(
    `SELECT evidence FROM lane_strategy_history
      WHERE lane = ? AND event = 'strategy_submitted'
        AND seq > COALESCE((SELECT MAX(seq) FROM lane_strategy_history WHERE lane = ? AND event = 'lane_revalidated'), 0)
      ORDER BY seq DESC`, [lane, lane]);
  return rows.flatMap((r) => {
    const e = parseEvidence(r.evidence);
    return typeof e.fingerprint === "string" && e.spec !== undefined
      ? [{ fingerprint: e.fingerprint, specJson: JSON.stringify(e.spec) }]
      : [];
  });
}

/**
 * Records a validated declarative Strategy as the lane's next one: ONE 'strategy_submitted' history row carrying the spec and its fingerprint.
 * Idempotent per (lane, fingerprint) within the cycle; refused (false) for an unknown lane or a fingerprint that already failed this cycle.
 */
export async function submitStrategy(db: DbDriver, lane: string, spec: unknown, by: string, now: string): Promise<{ ok: true; fingerprint: string } | { ok: false; error: string }> {
  const specJson = JSON.stringify(spec);
  const fingerprint = strategyFingerprint({ kind: "recipe", lane, specJson });
  if ((await failedStrategyFingerprints(db, lane)).has(fingerprint)) return { ok: false, error: "strategy_already_failed" };
  if ((await submittedStrategies(db, lane)).some((x) => x.fingerprint === fingerprint)) return { ok: true, fingerprint };
  const rows = await db.query<{ id: number }>(
    `INSERT INTO lane_strategy_history (lane, seq, event, from_lifecycle, to_lifecycle, strategy_kind, recipe_id, reason, evidence, at)
     SELECT c.lane, (SELECT COALESCE(MAX(seq), 0) + 1 FROM lane_strategy_history WHERE lane = c.lane), 'strategy_submitted', c.lifecycle, c.lifecycle, 'recipe', NULL, NULL, ?, ?
       FROM lane_strategy_catalog c WHERE c.lane = ? RETURNING id`,
    [JSON.stringify({ fingerprint, spec: JSON.parse(specJson), by }), now, lane]);
  return rows.length === 1 ? { ok: true, fingerprint } : { ok: false, error: "lane_not_found" };
}

/**
 * The strategy the normal Discovery run attempts next: the newest submitted Strategy not yet failed, else the effective
 * strategy (active recipe or built-in) when not yet failed, else the "no strategy" identity when not yet failed. null = every option failed
 * once: the lane is Unresolved until a new Strategy is submitted or the lane is revalidated. A failed Strategy is never selected again.
 */
export async function nextLaneStrategy(db: DbDriver, lane: string): Promise<NextStrategy | null> {
  const failed = await failedStrategyFingerprints(db, lane);
  const submitted = await submittedStrategies(db, lane);
  return pickNextStrategy(failed, submitted, await baseLaneStrategy(db, lane));
}

/** THE next-strategy decision over already-read facts (newest submitted not yet failed, else the base when not failed, else null = Unresolved). */
function pickNextStrategy(failed: Set<string>, submitted: { fingerprint: string; specJson: string }[], base: NextStrategy): NextStrategy | null {
  for (const sub of submitted) {
    if (!failed.has(sub.fingerprint)) return { kind: "recipe", recipeId: null, fingerprint: sub.fingerprint, specJson: sub.specJson };
  }
  return failed.has(base.fingerprint) ? null : base;
}

const baseOf = (lane: string, eff: Effective | null): NextStrategy => (eff ? { kind: eff.kind, recipeId: eff.recipeId, fingerprint: eff.fingerprint } : { kind: null, recipeId: null, fingerprint: noStrategyFingerprint(lane) });

/**
 * Bulk form of `nextLaneStrategy` + `listStrategyAttempts` for the Lane Strategy Catalog: for the given lanes, the Strategy attempts of every
 * Unresolved lane (the same decision, `pickNextStrategy`, over the same facts), in a bounded number of queries instead of several per lane.
 * Lanes that still have a next Strategy are absent from the result.
 */
export async function listUnresolvedLaneAttempts(db: DbDriver, lanes: readonly string[]): Promise<Map<string, Awaited<ReturnType<typeof listStrategyAttempts>>>> {
  const out = new Map<string, Awaited<ReturnType<typeof listStrategyAttempts>>>();
  if (!lanes.length) return out;
  const wanted = new Set(lanes);
  const [historyRows, recipeRows] = await Promise.all([
    db.query<{ lane: string; seq: number; event: string; kind: string | null; recipe_id: number | null; reason: string | null; evidence: unknown; at: string }>(
      "SELECT lane, seq, event, strategy_kind AS kind, recipe_id, reason, evidence, at FROM lane_strategy_history WHERE event IN ('lane_revalidated','strategy_attempt_failed','strategy_submitted') ORDER BY lane, seq",
    ),
    db.query<{ provider: string; id: number; spec_json: string }>("SELECT provider, id, spec_json FROM provider_recipes WHERE board = '' AND status = 'active'"),
  ]);
  const cycleOf = new Map<string, number>();
  for (const row of historyRows) if (wanted.has(row.lane) && row.event === "lane_revalidated") cycleOf.set(row.lane, Math.max(cycleOf.get(row.lane) ?? 0, row.seq));
  const failedOf = new Map<string, Set<string>>();
  const submittedOf = new Map<string, { fingerprint: string; specJson: string }[]>();
  const attemptsOf = new Map<string, Awaited<ReturnType<typeof listStrategyAttempts>>>();
  for (const row of historyRows) {
    if (!wanted.has(row.lane) || row.seq <= (cycleOf.get(row.lane) ?? 0)) continue;
    const evidence = parseEvidence(row.evidence);
    if (row.event === "strategy_attempt_failed") {
      if (typeof evidence.fingerprint === "string") {
        let failed = failedOf.get(row.lane); if (!failed) failedOf.set(row.lane, (failed = new Set())); failed.add(evidence.fingerprint);
      }
      let attempts = attemptsOf.get(row.lane); if (!attempts) attemptsOf.set(row.lane, (attempts = []));
      attempts.push({ seq: row.seq, kind: row.kind, recipeId: row.recipe_id, reason: row.reason, fingerprint: typeof evidence.fingerprint === "string" ? evidence.fingerprint : null, runId: Number.isFinite(Number(evidence.runId)) ? Number(evidence.runId) : null, at: row.at });
    } else if (row.event === "strategy_submitted" && typeof evidence.fingerprint === "string" && evidence.spec !== undefined) {
      let submitted = submittedOf.get(row.lane); if (!submitted) submittedOf.set(row.lane, (submitted = []));
      submitted.unshift({ fingerprint: evidence.fingerprint, specJson: JSON.stringify(evidence.spec) });
    }
  }
  const recipeOf = new Map<string, { id: number; spec_json: string }>();
  for (const row of recipeRows) if (!recipeOf.has(row.provider)) recipeOf.set(row.provider, { id: row.id, spec_json: row.spec_json });
  for (const lane of lanes) {
    const next = pickNextStrategy(failedOf.get(lane) ?? new Set(), submittedOf.get(lane) ?? [], baseOf(lane, effectiveOf(lane, recipeOf.get(lane))));
    if (next === null) out.set(lane, attemptsOf.get(lane) ?? []);
  }
  return out;
}

/** The lane's effective strategy (active recipe or built-in), or the "no strategy" identity when it has neither: what a run without a submitted Strategy attempts. */
export async function baseLaneStrategy(db: DbDriver, lane: string): Promise<NextStrategy> {
  return baseOf(lane, await effectiveStrategy(db, lane));
}

/**
 * Records a failed Strategy attempt ONCE (same lane + fingerprint in the same cycle is a no-op). Fenced like the run settlement: refused when
 * a Revalidate happened after this run started. Returns true when a row was appended.
 */
export async function recordStrategyAttemptFailed(
  db: DbDriver, lane: string, attempt: { fingerprint: string; kind: StrategyKind | null; recipeId: number | null; reason: string; runId: number }, now: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const lock = tx.kind === "postgres" ? " FOR UPDATE" : "";
    const current = (await tx.query<{ lifecycle: Lifecycle }>(`SELECT lifecycle FROM lane_strategy_catalog WHERE lane = ?${lock}`, [lane]))[0];
    if (!current) return false;
    const history = await tx.query<{ seq: number; event: string; evidence: unknown }>(
      "SELECT seq, event, evidence FROM lane_strategy_history WHERE lane = ? AND event IN ('lane_revalidated','discovery_run_started','strategy_attempt_failed') ORDER BY seq",
      [lane],
    );
    let cycle = 0;
    let runStarted = 0;
    for (const row of history) {
      if (row.event === "lane_revalidated") cycle = Math.max(cycle, row.seq);
      const evidence = parseEvidence(row.evidence);
      if (row.event === "discovery_run_started" && Number(evidence.runId) === attempt.runId) runStarted = Math.max(runStarted, row.seq);
    }
    if (cycle > runStarted) return false;
    for (const row of history) {
      if (row.event !== "strategy_attempt_failed" || row.seq <= cycle) continue;
      if (parseEvidence(row.evidence).fingerprint === attempt.fingerprint) return false;
    }
    await appendHistory(tx, lane, "strategy_attempt_failed", current.lifecycle, current.lifecycle,
      attempt.kind ? { kind: attempt.kind, recipeId: attempt.recipeId } : null,
      attempt.reason, JSON.stringify({ fingerprint: attempt.fingerprint, runId: attempt.runId }), now);
    return true;
  });
}

/** Prior Strategy attempts of the lane's current cycle, oldest first (the context a fresh session needs to avoid repeating a failed idea). */
export async function listStrategyAttempts(db: DbDriver, lane: string): Promise<{ seq: number; kind: string | null; recipeId: number | null; reason: string | null; fingerprint: string | null; runId: number | null; at: string }[]> {
  const rows = await db.query<{ seq: number; kind: string | null; recipe_id: number | null; reason: string | null; evidence: unknown; at: string }>(
    "SELECT seq, strategy_kind AS kind, recipe_id, reason, evidence, at FROM lane_strategy_history WHERE lane = ? AND event = 'strategy_attempt_failed' ORDER BY seq",
    [lane],
  );
  return rows.map((row) => {
    const evidence = parseEvidence(row.evidence);
    return { seq: row.seq, kind: row.kind, recipeId: row.recipe_id, reason: row.reason, fingerprint: typeof evidence.fingerprint === "string" ? evidence.fingerprint : null, runId: Number.isFinite(Number(evidence.runId)) ? Number(evidence.runId) : null, at: row.at };
  });
}
