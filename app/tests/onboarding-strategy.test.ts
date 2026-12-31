// tests/onboarding-strategy.test.ts — Taiga SCOPE Task #683: the strategy resolver, derived stage (V0-V9), the release
// predicate and the shared pick order. Pure.
import { pass, fail } from './helpers.mjs';
import { STAGES, hasBuiltInFetchCapability, hasBuiltInReadCapability, isReleased, pickOrder, resolveStrategy, stageOf, type PickCandidate } from '../src/onboarding-strategy.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
// The resolver never routes: the Lane Strategy Catalog router supplies `route` (Task #781/#838) and `group` is exactly that route.
const base = { lane: 'ngc.wd1.myworkdayjobs.com', builtInRead: false, builtInFetch: false, laneState: 'onboarded' as const, route: 'discovery' as const };

// resolver
const builtin = resolveStrategy({ ...base, builtInRead: true, builtInFetch: true, route: 'execution' });
check(builtin.read.source === 'builtin' && builtin.fetch.source === 'builtin' && builtin.group === 'execution' && builtin.family === 'Workday', 'built-in read+fetch with an Execution route = execution, family derived');
check(hasBuiltInReadCapability('linkedin.com') && hasBuiltInFetchCapability('linkedin.com'), 'LinkedIn is a versioned built-in FETCH+READ Adapter');
const linkedIn = resolveStrategy({ ...base, lane: 'linkedin.com', builtInRead: hasBuiltInReadCapability('linkedin.com'), builtInFetch: hasBuiltInFetchCapability('linkedin.com'), route: 'execution' });
check(linkedIn.read.method === 'builtin' && linkedIn.fetch.method === 'provider-api' && linkedIn.fetch.source === 'builtin' && linkedIn.group === 'execution', 'LinkedIn Adapter executes through the provider rung, not generic Discovery');
const boardWins = resolveStrategy({ ...base, board: 'acme', boardRecipe: { id: 7, version: 2 }, laneRecipe: { id: 3, version: 1 }, builtInRead: true });
check(boardWins.read.hit === 'board' && boardWins.read.recipeId === 7 && boardWins.read.version === 2, 'board recipe beats lane recipe and built-in');
const laneRecipe = resolveStrategy({ ...base, board: 'acme', laneRecipe: { id: 3, version: 1 }, builtInRead: true });
check(laneRecipe.read.hit === 'lane' && laneRecipe.read.recipeId === 3, 'lane recipe beats built-in when no board recipe');
const boardlessIgnoresBoardRecipe = resolveStrategy({ ...base, boardRecipe: { id: 7, version: 2 } });
check(boardlessIgnoresBoardRecipe.read.method === 'none', 'a board recipe never applies to a lane resolved without a board');
const unknown = resolveStrategy({ ...base });
check(unknown.read.method === 'none' && unknown.fetch.method === 'ladder' && unknown.fetch.source === 'default' && unknown.group === 'discovery', 'unknown strategy = default ladder fetch, discovery group');
const blocked = resolveStrategy({ ...base, builtInRead: true, laneState: 'blocked', route: 'none' });
check(blocked.group === 'none' && !blocked.runnable, 'a lane routed none is visible but not runnable');
const recovery = resolveStrategy({ ...base, builtInRead: true, laneState: 'in_review' });
check(recovery.group === 'discovery' && recovery.runnable, 'in_review lane routed to Discovery is automatic Recovery (discovery group)');
const recipePending = resolveStrategy({ ...base, laneRecipe: { id: 1, version: 1 }, laneState: 'pending', route: 'execution' });
check(recipePending.group === 'execution' && recipePending.read.method === 'recipe', 'an Execution route is honoured whatever the lane state (pending)');
const builtinPending = resolveStrategy({ ...base, builtInRead: true, laneState: 'pending' });
check(builtinPending.group === 'discovery', 'a built-in capability alone does not route: the group is the supplied Discovery route');

// stage
const now = '2026-10-15T00:00:00Z';
const none = { hold: null, retry: null, verified: false, now };
check(stageOf({ ...none }) === 'V0', 'V0 new posting without retry');
check(stageOf({ ...none, retry: { status: 'pending', retryExhausted: false, attemptCount: 0, nextRetryAt: now } }) === 'V2', 'V2 registered due retry, no attempt yet (ADR-0072: attempt_count 0 is not General Intake)');
check(stageOf({ ...none, retry: { status: 'pending', retryExhausted: false, attemptCount: 2, nextRetryAt: '2026-10-14T00:00:00Z' } }) === 'V2', 'V2 due retry');
check(stageOf({ ...none, retry: { status: 'pending', retryExhausted: false, attemptCount: 2, nextRetryAt: '2026-10-16T00:00:00Z' } }) === 'V1', 'V1 waiting for a future retry');
check(stageOf({ ...none, inFlight: true, retry: { status: 'pending', retryExhausted: false, attemptCount: 1, nextRetryAt: now } }) === 'V3', 'V3 in flight');
check(stageOf({ ...none, retry: { status: 'pending', retryExhausted: false, attemptCount: 9, nextRetryAt: now } }) === 'V2', 'Task #892: a repeatedly failed posting is Due (V2) once its pacing wait ends; there is no Slow cadence stage');
check(!(STAGES as readonly string[]).includes('V4'), 'no V4 / Slow cadence stage remains');
check(stageOf({ ...none, hold: 'description_insufficient' }) === 'V5', 'V5 content hold');
check(stageOf({ ...none, retry: { status: 'mismatch', retryExhausted: false, attemptCount: 1, nextRetryAt: null } }) === 'V6', 'V6 identity mismatch');
check(stageOf({ ...none, verified: true }) === 'V7', 'V7 verified, no retry, no hold');
check(stageOf({ ...none, retry: { status: 'expired', retryExhausted: false, attemptCount: 1, nextRetryAt: null } }) === 'V8', 'V8 proven expiry');
check(stageOf({ ...none, deleted: true }) === 'V9', 'V9 deleted');
check(stageOf({ ...none, hold: 'migration_control', verified: true }) === 'V1', 'legacy lane-gate hold reads as waiting, never released');

// release
const rel = { hold: null, retry: null, verified: true, identityOk: true, structuredContent: true, liveness: 'alive' as const };
check(isReleased(rel), 'released when everything resolved');
check(!isReleased({ ...rel, retry: { status: 'pending', retryExhausted: false, attemptCount: 1, nextRetryAt: null } }), 'unresolved retry is not released even with hold NULL');
check(!isReleased({ ...rel, structuredContent: false }) && !isReleased({ ...rel, identityOk: false }) && !isReleased({ ...rel, liveness: 'expired' }) && !isReleased({ ...rel, verified: false }), 'content/identity/liveness/verification each block release');

// pick order
const c = (postingId: number, group: PickCandidate['group'], queuedAt: string, stage: PickCandidate['stage'] = 'V0', extra: Partial<PickCandidate> = {}): PickCandidate => ({ postingId, lane: 'l', group, stage, queuedAt, ...extra });
const ordered = pickOrder([
  c(1, 'execution', '2026-10-14T03:00:00Z'),
  c(2, 'discovery', '2026-10-14T05:00:00Z'),
  c(3, 'none', '2026-10-14T01:00:00Z'),
  c(4, 'execution', '2026-10-14T02:00:00Z', 'V1'),
  c(5, 'execution', '2026-10-14T04:00:00Z', 'V0', { nextEligibleAt: '2026-10-16T00:00:00Z' }),
], { now });
check(ordered.map((x) => x.postingId).join(',') === '3,4,1,5,2', 'pickOrder is canonical FIFO only; readiness partitioning belongs to onboarding-readiness/queue ownership');
check(ordered[0].postingId === 3 && ordered[1].postingId === 4, 'canonical FIFO is independent of worker class, stage and timing state');
const again = pickOrder([...ordered].reverse(), { now });
check(again.map((x) => x.postingId).join(',') === ordered.map((x) => x.postingId).join(','), 'pick order is deterministic regardless of input order');

// Task #784 (GPT audit): runnable is derived from the canonical group only, never from the legacy shadow.
const blockedByCatalog = resolveStrategy({ ...base, builtInRead: true, builtInFetch: true, laneState: 'onboarded', route: 'none' });
check(blockedByCatalog.group === 'none' && blockedByCatalog.runnable === false, 'Catalog route none + stale non-blocked legacy shadow => group none AND runnable false');
const runnableDiscovery = resolveStrategy({ ...base, laneState: 'pending', route: 'discovery' });
check(runnableDiscovery.group === 'discovery' && runnableDiscovery.runnable === true, 'a Discovery route is runnable');
