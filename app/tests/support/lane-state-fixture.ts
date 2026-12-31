// tests/support/lane-state-fixture.ts — Taiga SCOPE Task #838: TEST-ONLY seeding/reading helpers that speak the old five-state lane
// vocabulary on top of the Lane Strategy Catalog (lane level) and board_evidence (board level). Production code has no such writer:
// provider_onboarding no longer exists. Lane states are seeded through the Catalog owner's public API and read back as the DERIVED
// presentation vocabulary (laneStateOf); board states go through the board evidence owner.
import type { DbDriver } from '../../src/db/driver.ts';
import { getBoardEvidence, listBoardEvidence, setBoardEvidence, type BoardState } from '../../src/board-evidence-store.ts';
import { getLane, laneStateOf, listLanes, parkLane, promoteOrHold, reconcileLaneStrategy, transition, type StrategyProof } from '../../src/lane-strategy-catalog.ts';
import type { LaneTrustState } from '../../src/lane-strategy-router.ts';

export type OnboardingState = LaneTrustState;
export interface OnboardingRecord {
  provider: string; board: string | null; state: OnboardingState; previousState: OnboardingState | null;
  reason: string | null; evidence: string | null; stateChangedAt: string;
}

/** Seeds a lane-level state through the Catalog (the legacy meaning of each word), or a board record through its owner. */
export async function setOnboardingState(
  db: DbDriver, scope: { provider: string; board?: string | null }, state: OnboardingState,
  detail: { reason?: string | null; evidence?: string | null; proof?: StrategyProof } = {},
): Promise<void> {
  if (!['pending', 'canary', 'onboarded', 'in_review', 'blocked'].includes(state)) throw new Error(`unknown onboarding state "${state}"`);
  if (scope.board) { await setBoardEvidence(db, { provider: scope.provider, board: scope.board }, state as BoardState, detail); return; }
  const d = { reason: detail.reason ?? `seed:${state}`, evidence: detail.evidence ?? null, proof: detail.proof };
  if (state === 'blocked') await transition(db, scope.provider, 'blocked', d);
  else if (state === 'onboarded') await promoteOrHold(db, scope.provider, d);
  else if (state === 'pending') { if ((await getLane(db, scope.provider))?.lifecycle === 'active') await reconcileLaneStrategy(db, scope.provider, d); else await transition(db, scope.provider, 'discovery', d); }
  else await parkLane(db, scope.provider, d); // canary / in_review
}

export async function getOnboardingState(db: DbDriver, provider: string, board: string | null = null): Promise<OnboardingRecord | null> {
  if (board) {
    const b = await getBoardEvidence(db, provider, board);
    return b ? { provider, board, state: b.state, previousState: b.previousState, reason: b.reason, evidence: b.evidence, stateChangedAt: b.stateChangedAt } : null;
  }
  const e = await getLane(db, provider);
  return e ? { provider, board: null, state: await laneStateOf(db, provider), previousState: null, reason: e.reason, evidence: e.evidence, stateChangedAt: e.lifecycleChangedAt } : null;
}

export async function listOnboarding(db: DbDriver, state?: OnboardingState): Promise<OnboardingRecord[]> {
  const out: OnboardingRecord[] = [];
  for (const e of await listLanes(db)) out.push({ provider: e.lane, board: null, state: await laneStateOf(db, e.lane), previousState: null, reason: e.reason, evidence: e.evidence, stateChangedAt: e.lifecycleChangedAt });
  for (const b of await listBoardEvidence(db)) out.push({ provider: b.provider, board: b.board, state: b.state, previousState: b.previousState, reason: b.reason, evidence: b.evidence, stateChangedAt: b.stateChangedAt });
  return state ? out.filter((r) => r.state === state) : out;
}
