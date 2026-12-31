// src/retrieval-retry-run.ts — the retrieval execution primitive: runs ONE scoped cycle of the retry worker. Taiga SCOPE Story #495 / Task #497.
// Task #837: it is NOT a scheduler and has no command-line entry; the onboarding orchestrator/pool (src/onboarding-orchestrator-run.ts) is its only
// caller. It composes the real ladder from configuration and hands it to the generic worker.
// Every value comes from runtime_settings; nothing here is a provider rule.
import { reevaluationSettlementHook } from "./retrieval-recheck.ts";
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import { createLogger, readLoggingPolicy } from "./logger.ts";
import { getActiveRecipe } from "./provider-recipe-store.ts";
import { onboardingScopeOf } from "./onboarding-eligibility-store.ts";
import type { RecipeSpec } from "./provider-recipe.ts";
import { createHostPacer, retrieveJobContent, type StageExecutor } from "./retrieval-ladder.ts";
import { browserExecutor, httpExecutor, providerExecutor } from "./retrieval-executors.ts";
import { readRetryPolicy, type RetryPolicy } from "./retrieval-retry-config.ts";
import { providerLaneKey, runRetryCycle, type CycleSummary, type RetryWorkerDeps } from "./retrieval-retry-worker.ts";
import { RETRIEVAL_RULES_VERSION } from "./retrieval-self-audit.ts";
import { rulesVersionApplied } from "./retrieval-self-audit.ts";
import { applyOutcomePolicy, sweepOutcomePolicies, type SweepResult } from "./retrieval-outcome-policy.ts";

const COMPONENT = "retrieval-retry-task";
const ADMISSION_RECHECK_MS = 2000;

/**
 * Task #759: the unit-boundary stop driven by the shared admission. Returns a `shouldStop` that re-reads admission at most every `recheckMs`
 * and, once it reads closed, stays closed for the rest of the run (a Stop is not undone by a later Start inside the same run; the next
 * scheduled run starts clean). Only consulted between units, so the unit in hand finishes. `onClosed` fires once.
 */
export function createAdmissionGate(admission: () => Promise<boolean>, onClosed: () => void, recheckMs: number = ADMISSION_RECHECK_MS, clock: () => number = Date.now): () => Promise<boolean> {
  let closed = false;
  let last = Number.NEGATIVE_INFINITY;
  return async () => {
    if (closed) return true;
    if (clock() - last < recheckMs) return false;
    last = clock();
    if (await admission()) return false;
    closed = true;
    onClosed();
    return true;
  };
}

/** The real stage executors and ladder policy for one policy snapshot. */
export function buildLadderDeps(policy: RetryPolicy, noWait = false, mode: "execution" | "discovery" | "retry" | "heavy" = "discovery") {
  const fast: StageExecutor[] = [
    providerExecutor({ timeoutMs: policy.httpTimeoutMs }),
    httpExecutor({ timeoutMs: policy.httpTimeoutMs }),
    browserExecutor({ stage: "firefox", timeoutMs: policy.browserTimeoutMs, hydrationWaitMs: policy.browserHydrationMs }),
  ];
  const executors: StageExecutor[] = mode === "heavy"
    ? [browserExecutor({ stage: "webkit", timeoutMs: policy.browserTimeoutMs, hydrationWaitMs: policy.browserHydrationMs })]
    : mode === "discovery" ? fast : [...fast, browserExecutor({ stage: "webkit", timeoutMs: policy.browserTimeoutMs, hydrationWaitMs: policy.browserHydrationMs })];
  return {
    executors,
    // The worker owns waiting (queue + cooldown), so the ladder never sleeps through a Retry-After inline.
    policy: { minSpacingMs: (_host: string) => 0, retryAfterCeilingSeconds: 0 },
    pacer: createHostPacer(() => Date.now(), (ms) => new Promise<void>((r) => setTimeout(r, ms))),
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    // Task #776: the nonblocking onboarding path yields on an unmet host spacing instead of sleeping inside the ladder.
    noWait,
  };
}

/**
 * Task #893: THE adapter every Discovery step execution goes through (orchestrator daemon and the governed manual run action alike): the same scoped runOnce with
 * the complete request, including the submitted Strategy, so the two paths can never execute one checkpoint differently.
 */
export async function runDiscoveryStep(
  dbPath: string, runLabel: string,
  req: { mode?: "execution" | "discovery" | "retry" | "heavy"; capacityLimit?: number; lanes: string[]; postingIds: number[]; strategy?: { fingerprint: string; spec: RecipeSpec }; onAttempt?: RetryWorkerDeps["onAttempt"] },
  opts: { shouldStop?: () => boolean } = {},
): Promise<{ attempted: number; verified: number }> {
  // Pacing/yield policy has ONE value here (noWait): the onboarding path always yields on an unmet host spacing instead of sleeping inside the ladder (Task #776), whoever advanced the
  // checkpoint. Only process-specific cancellation (shouldStop) may differ between callers.
  const summary = await runOnce(dbPath, runLabel, { providers: req.lanes, postingIds: req.postingIds, limit: req.postingIds.length, strategy: req.strategy, onAttempt: req.onAttempt, noWait: true, mode: req.mode ?? "discovery", capacityLimit: req.capacityLimit, shouldStop: opts.shouldStop });
  return { attempted: summary.attempted, verified: summary.verified };
}

/**
 * `opts.limit` caps the items a scoped lane execution may attempt. The cycle is STRUCTURALLY scoped (Task #837): `opts.providers` is required and the run only
 * touches those provider lanes (and, when given, those postings). There is no whole-queue mode: backlog registration, the rules self-audit and the
 * re-evaluation catch-up belong to the onboarding pool's strategy-health maintenance lane and are not reachable from here.
 */
export async function runOnce(dbPath: string = runtimeDatabaseTarget(), runId: string = `retrieval-retry-${Date.now().toString(36)}`, opts: { providers: string[]; limit?: number; postingIds?: number[]; shouldStop?: () => boolean; noWait?: boolean; mode?: "execution" | "discovery" | "retry" | "heavy"; capacityLimit?: number; onAttempt?: RetryWorkerDeps["onAttempt"]; /** Task #893: the submitted Strategy a Discovery step attempts; it takes precedence over the active recipe for this scoped execution only. */ strategy?: { fingerprint: string; spec: RecipeSpec } }): Promise<CycleSummary> {
  if (!opts?.providers?.length) throw new Error("retrieval-retry-run: runOnce is scoped-only; opts.providers is required (the whole-queue cycle was retired by Task #837)");
  const db = new DbDriver(dbPath);
  try {
    const policy = await readRetryPolicy(db);
    const logPolicy = await readLoggingPolicy(db);
    const log = createLogger({ component: COMPONENT, jobId: "retrieval-retry" });
    const ladderDeps = buildLadderDeps(policy, opts.noWait === true, opts.mode ?? "discovery");
    // A cycle that started under older rules must not keep producing verdicts: the audit of the next cycle re-evaluates everyone.
    const recipeCache = new Map<string, { ref: { id: number; version: number }; spec: RecipeSpec } | null>();
    let lastCheck = 0;
    let stale = false;
    const shouldStop = async () => {
      // Supervisor cancellation (SIGTERM): stop between postings of the batch; the posting in flight completes.
      if (opts.shouldStop?.()) return true;
      if (stale) return true;
      if (Date.now() - lastCheck < 5000) return false;
      lastCheck = Date.now();
      const applied = await rulesVersionApplied(db);
      stale = applied !== null && applied !== RETRIEVAL_RULES_VERSION;
      if (stale) log.write({ runId, level: "WARN", event: "cycle.stale_rules", status: "info", step: "selfaudit", metadata: { running: RETRIEVAL_RULES_VERSION, applied }, policy: logPolicy });
      return stale;
    };
    const summary = await runRetryCycle({
      mode: opts.mode ?? "discovery",
      capacityLimit: opts.capacityLimit,
      providers: opts.providers,
      maxItemsPerLane: opts.limit,
      postingIds: opts.postingIds,
      shouldStop,
      db,
      now: () => new Date(),
      // A posting-level resume may request a future instant; production waits only for that posting's durable next-at.
      noWait: opts.noWait,
      onAttempt: opts.onAttempt,
      waitUntil: (iso) => new Promise<void>((r) => setTimeout(r, Math.max(0, Math.min(Date.parse(iso) - Date.now(), 300_000)))),
      // The active recipe of the lane (host) annotates the evidence; a missing recipe is the normal case today (code path unchanged).
      retrieve: async (request) => {
        const recipe = opts.strategy ? { ref: { fingerprint: opts.strategy.fingerprint }, spec: opts.strategy.spec } : await activeRecipeFor(db, request.retrievalUrl ?? request.posting.url, recipeCache);
        return retrieveJobContent(request, recipe ? { ...ladderDeps, recipe } : ladderDeps);
      },
      log: (level, event, metadata) => log.write({ runId, level, event, status: "info", step: event, metadata: { mode: opts.mode ?? "discovery", ...(metadata ?? {}) }, policy: logPolicy }),
      // Task #786 / Issue #821: Re-evaluation Cases settle on the governed retrieval completion, not on a GET.
      onAttemptCompleted: reevaluationSettlementHook((event, metadata) => log.write({ runId, level: "ERROR", event, status: "failed", step: "reevaluation", metadata, policy: logPolicy })),
      // The configured expired_action / mismatch_action, applied to every record the worker settles. A delete is logged
      // with its reason and the rows removed (dry-run is the sweep below).
      onSettled: async (settledDb, record, _decision, retryPolicy) => {
        const result = await applyOutcomePolicy(settledDb, record, retryPolicy);
        if (result.action !== "untouched") {
          log.write({ runId, level: result.action === "refused" ? "WARN" : "INFO", event: `policy.${result.action}`, status: "info", step: "policy", metadata: { ...result }, policy: logPolicy });
        }
      },
    });
    return summary;
  } finally {
    await db.close();
  }
}

/** Active recipe for the host of a URL (provider = host, board-less scope), cached for the cycle. */
export async function activeRecipeFor(db: DbDriver, url: string, cache: Map<string, { ref: { id: number; version: number }; spec: RecipeSpec } | null>) {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  // Per posting: active recipe(lane, board) > active recipe(lane) > recipe of the raw host (family hosts keep their old key).
  const scope = onboardingScopeOf(url);
  const key = `${scope.provider}|${scope.board ?? ""}|${host}`;
  if (!cache.has(key)) {
    const r = (scope.board ? await getActiveRecipe(db, scope.provider, scope.board) : null)
      ?? await getActiveRecipe(db, scope.provider) ?? (host !== scope.provider ? await getActiveRecipe(db, host) : null);
    cache.set(key, r ? { ref: { id: r.id, version: r.version }, spec: r.spec } : null);
  }
  return cache.get(key) ?? null;
}

/** Applies the configured policies to records already settled as expired/mismatch; `--dry-run` only reports. */
export async function sweepOnce(dbPath: string = runtimeDatabaseTarget(), opts: { dryRun: boolean }): Promise<SweepResult> {
  const db = new DbDriver(dbPath);
  try {
    const policy = await readRetryPolicy(db);
    return await sweepOutcomePolicies(db, policy, opts);
  } finally {
    await db.close();
  }
}
