// src/onboarding-eligibility-store.ts — posting eligibility and onboarding policy (Taiga SCOPE Story #610 / Task #633, Epic #608;
// Task #838 retired the lane-state shadow that used to live here). A posting keeps only `postings.onboarding_hold` (null =
// eligible), separate from `postings.queue_state`, and never touches identity, content or dedup. Lane trust is owned by the
// Lane Strategy Catalog; board evidence by board-evidence-store.ts. This module only READS them to decide an entry hold.
//
// WRITERS: holdPosting, releasePosting (callers: the entry gate and promotion, Stories #611/#612).
// READERS: ELIGIBLE_SQL is the ONE predicate every inbox/ranking/counter reader must use (Story #611 wires them);
//          decideEntryHold, countByHold, readOnboardingPolicy, readLaneDenylist.
import type { DbDriver } from "./db/driver.ts";
import { PROVIDER_ONBOARDING_SEED } from "./db/seeds.ts";
import { getBoardEvidence } from "./board-evidence-store.ts";
import { laneStateOf } from "./lane-strategy-catalog.ts";

/**
 * The shared read predicate (SQL form of isReleased, Task #683): the posting (alias `p`) is not held, has no unresolved retrieval
 * work, has a retrieval/revalidation verification and its liveness is not expired. Equality with `isReleased` over the canonical
 * inputs (onboarding-release-adapter.ts) is proven by the agreement test; `onboarding_hold IS NULL` alone never releases.
 */
export const ELIGIBLE_SQL = `p.onboarding_hold IS NULL
  AND NOT EXISTS (SELECT 1 FROM retrieval_retries rr_open WHERE rr_open.posting_id = p.id)
  AND EXISTS (SELECT 1 FROM liveness_events le_ok WHERE le_ok.posting_id = p.id AND le_ok.code IN ('retrieval_verified','revalidation_live'))
  AND NOT EXISTS (SELECT 1 FROM job_liveness jl_x WHERE jl_x.posting_id = p.id AND jl_x.result = 'expired')`;

/** Hold reason of a posting whose only links are click redirectors: it stays listed, but is never retrieved or onboarded. */
export const TRACKING_LINK_HOLD = "tracking_link";

// Click redirectors that are never requested (same prefix as extraction-adapters/digest-row-adapters.ts, `resolveLink: false`).
const TRACKING_LINK_PREFIX = "https://clicks.alerts.myjobhelper.com/f/";

export function isTrackingLink(url: string): boolean {
  return url.toLowerCase().startsWith(TRACKING_LINK_PREFIX);
}

/** SQL: the posting `postingId` has sources and every one of them is a tracking link. */
export function trackingOnlySql(postingId: string): string {
  const real = `LOWER(COALESCE(tl.canonical_url, '')) NOT LIKE '${TRACKING_LINK_PREFIX}%'`;
  return `EXISTS (SELECT 1 FROM posting_sources tl WHERE tl.posting_id = ${postingId})
    AND NOT EXISTS (SELECT 1 FROM posting_sources tl WHERE tl.posting_id = ${postingId} AND ${real})`;
}

/** Holds one posting (reason code, non-empty); false when no posting has that id. Eligibility only: nothing else changes. */
export async function holdPosting(db: DbDriver, postingId: number, reason: string): Promise<boolean> {
  if (!reason.trim()) throw new Error("a hold needs a reason code");
  const rows = await db.query<{ id: number }>("UPDATE postings SET onboarding_hold = ? WHERE id = ? RETURNING id", [reason, postingId]);
  return rows.length > 0;
}

/** Makes one posting eligible again; false when no posting has that id. Idempotent. */
export async function releasePosting(db: DbDriver, postingId: number): Promise<boolean> {
  const rows = await db.query<{ id: number }>("UPDATE postings SET onboarding_hold = NULL WHERE id = ? RETURNING id", [postingId]);
  return rows.length > 0;
}

/** Postings per queue_state split into eligible and held; held + eligible always equals the queue_state total. */
export async function countByHold(db: DbDriver): Promise<Record<string, { eligible: number; held: number }>> {
  const out: Record<string, { eligible: number; held: number }> = {};
  const rows = await db.query<{ state: string; held: number; n: number }>(
    "SELECT p.queue_state AS state, (p.onboarding_hold IS NOT NULL) AS held, COUNT(*) AS n FROM postings p GROUP BY p.queue_state, held",
  );
  for (const r of rows) (out[r.state] ??= { eligible: 0, held: 0 })[r.held ? "held" : "eligible"] = r.n;
  return out;
}

/**
 * Trust identity of a URL: the provider family it is retrieved from and, for a multi-tenant ATS, its board. The posting's
 * `posting_sources.provider` is NOT used (a Gmail-sourced Greenhouse link is still a Greenhouse retrieval).
 */
export function onboardingScopeOf(url: string): { provider: string; board: string | null } {
  let u: URL;
  try { u = new URL(url); } catch { return { provider: "unknown", board: null }; }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const first = u.pathname.split("/").filter(Boolean)[0]?.toLowerCase() ?? null;
  if (host === "greenhouse.io" || host.endsWith(".greenhouse.io")) return { provider: "greenhouse-api", board: first };
  if (host === "jobs.lever.co") return { provider: "lever-api", board: first };
  if (host === "jobs.ashbyhq.com") return { provider: "ashby-api", board: first };
  return { provider: host, board: null };
}

/**
 * The entry gate decision (Story #611): why a posting created from `url` is held, or null when it is eligible at once.
 * Only an `onboarded` scope is trusted; an unknown provider is pending by omission. A board record decides for its board, else the
 * lane's Catalog trust (Active = onboarded) decides.
 * The reason names the scope that decided: `board_<state>` | `provider_<state>`.
 */
export async function decideEntryHold(db: DbDriver, url: string): Promise<string | null> {
  if (isTrackingLink(url)) return TRACKING_LINK_HOLD;
  if (!(await readOnboardingPolicy(db)).gateEnabled) return null;
  const { provider, board } = onboardingScopeOf(url);
  if (board) {
    const own = await getBoardEvidence(db, provider, board);
    if (own) return own.state === "onboarded" ? null : `board_${own.state}`;
  }
  const state = await laneStateOf(db, provider);
  return state === "onboarded" ? null : `provider_${state}`;
}

export interface OnboardingPolicy {
  /** Master switch of the entry gate (runtime_settings `provider_onboarding_gate_enabled`); off = every new posting eligible. */
  gateEnabled: boolean;
  /** Distinct boards of one provider that must fail inside the window before the provider is downgraded. */
  downgradeBoards: number;
  downgradeWindowHours: number;
}

export const ONBOARDING_POLICY_KEYS: readonly string[] = PROVIDER_ONBOARDING_SEED.map(([k]) => k);

/** Reads the policy fresh from runtime_settings; missing rows are re-seeded, an invalid row is an error naming the key. */
/** Lanes explicitly quarantined/denied (runtime_settings `onboarding_lane_denylist`, comma separated; empty = none). */
export async function readLaneDenylist(db: DbDriver): Promise<string[]> {
  const r = (await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = 'onboarding_lane_denylist'"))[0];
  return (r?.value ?? "").split(",").map((p) => p.trim()).filter(Boolean);
}

export async function readOnboardingPolicy(db: DbDriver): Promise<OnboardingPolicy> {
  const load = async () => {
    const rows = await db.query<{ key: string; value: string }>(
      `SELECT key, value FROM runtime_settings WHERE key IN (${ONBOARDING_POLICY_KEYS.map(() => "?").join(",")})`,
      [...ONBOARDING_POLICY_KEYS],
    );
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  };
  let values = await load();
  if (ONBOARDING_POLICY_KEYS.some((k) => values[k] === undefined)) {
    const ts = new Date().toISOString();
    for (const [key, value] of PROVIDER_ONBOARDING_SEED) {
      await db.exec("INSERT INTO runtime_settings(key, value, updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING", [key, value, ts]);
    }
    values = await load();
  }
  const posInt = (key: string): number => {
    const n = Number(values[key]);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${key}: expected a positive integer, got "${values[key]}"`);
    return n;
  };
  const gate = values["provider_onboarding_gate_enabled"];
  if (gate !== "0" && gate !== "1") throw new Error(`provider_onboarding_gate_enabled: expected 0 or 1, got "${gate}"`);
  return {
    gateEnabled: gate === "1",
    downgradeBoards: posInt("provider_onboarding_downgrade_boards"),
    downgradeWindowHours: posInt("provider_onboarding_downgrade_window_hours"),
  };
}
