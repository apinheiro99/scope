// src/lib/read/onboarding.ts — the minimal Onboarding read model (Taiga SCOPE Story #611 / Task #637, Epic #608).
// Rows and counters come from the same SQL: lane trust (lane_strategy_catalog, derived) and board evidence (board_evidence) joined with the postings the entry gate holds.
// The UI holds no rule. `scopeOfUrl` is src/onboarding-eligibility-store.ts `onboardingScopeOf`, so the list and the gate agree.
import { onboardingScopeOf } from "../../onboarding-eligibility-store.ts";
import { laneTrustState, type Lifecycle } from "../../lane-strategy-router.ts";

export interface OnboardingScopeRow {
  provider: string;
  board: string | null;
  /** Lane: trust derived from the Catalog; board: its evidence state; `pending` for a scope with held postings but no record yet (pending by omission). */
  state: string;
  /** Last registry reason/evidence timestamp: the last recorded result for this scope. */
  reason: string | null;
  stateChangedAt: string | null;
  recorded: boolean;
  heldPostings: number;
}

export interface OnboardingOverview {
  totals: { eligible: number; held: number; byReason: Record<string, number> };
  scopes: OnboardingScopeRow[];
  policy: { entryGateEnabled: boolean };
}

import type { DbDriver } from "../../db/driver.ts";

export async function getOnboardingOverviewAsync(db: DbDriver): Promise<OnboardingOverview> {
  const [held, totalRows, lanes, boards, settings] = await Promise.all([
    db.query<{ reason: string; url: string | null }>(
      `SELECT p.onboarding_hold AS reason, ps.canonical_url AS url
         FROM postings p JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
        WHERE p.onboarding_hold IS NOT NULL`),
    db.query<{ n: number }>("SELECT COUNT(*) AS n FROM postings"),
    db.query<{ lane: string; lifecycle: Lifecycle; reason: string | null; lifecycle_changed_at: string; current_run_id: number | null }>(
      `SELECT c.lane, c.lifecycle, c.reason, c.lifecycle_changed_at, r.current_run_id
         FROM lane_strategy_catalog c LEFT JOIN lane_strategy_runtime r ON r.lane = c.lane ORDER BY c.lane`),
    db.query<{ provider: string; board: string; state: string; reason: string | null; state_changed_at: string }>(
      "SELECT provider, board, state, reason, state_changed_at FROM board_evidence ORDER BY provider, board"),
    db.query<{ key: string; value: string }>("SELECT key, value FROM runtime_settings WHERE key = ?", ["provider_onboarding_gate_enabled"]),
  ]);
  const key = (provider: string, board: string | null) => `${provider}\u0000${board ?? ""}`;
  const scopes = new Map<string, OnboardingScopeRow>();
  for (const r of lanes) scopes.set(key(r.lane, null), { provider: r.lane, board: null, state: laneTrustState(r.lifecycle, r.current_run_id !== null), reason: r.reason, stateChangedAt: r.lifecycle_changed_at, recorded: true, heldPostings: 0 });
  for (const r of boards) scopes.set(key(r.provider, r.board), { provider: r.provider, board: r.board, state: r.state, reason: r.reason, stateChangedAt: r.state_changed_at, recorded: true, heldPostings: 0 });
  const byReason: Record<string, number> = {};
  for (const h of held) {
    byReason[h.reason] = (byReason[h.reason] ?? 0) + 1;
    const scope = onboardingScopeOf(h.url ?? "");
    const target = scopes.get(key(scope.provider, scope.board)) ?? scopes.get(key(scope.provider, null)) ?? (() => {
      const row: OnboardingScopeRow = { provider: scope.provider, board: null, state: "pending", reason: null, stateChangedAt: null, recorded: false, heldPostings: 0 };
      scopes.set(key(scope.provider, null), row); return row;
    })();
    target.heldPostings++;
  }
  const setting = new Map(settings.map((x) => [x.key, x.value]));
  const total = Number(totalRows[0]?.n ?? 0);
  return {
    policy: { entryGateEnabled: setting.get("provider_onboarding_gate_enabled") !== "0" },
    totals: { eligible: total - held.length, held: held.length, byReason },
    scopes: [...scopes.values()].sort((a,b)=>b.heldPostings-a.heldPostings || a.provider.localeCompare(b.provider) || (a.board??"").localeCompare(b.board??"")),
  };
}
