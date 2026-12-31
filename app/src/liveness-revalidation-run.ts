#!/usr/bin/env node
// src/liveness-revalidation-run.ts — runs ONE cycle of the periodic revalidation lane (Taiga SCOPE Task #665). Own process and
// own connection, run by the onboarding pool as its own maintenance lane (maintenance:revalidation) beside the retry and Expired recheck lanes, so none starves another.
// Same ladder deps and same active recipe as the retry worker (buildLadderDeps / activeRecipeFor).
import { fileURLToPath } from "node:url";
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import { createLogger, readLoggingPolicy } from "./logger.ts";
import { retrieveJobContent } from "./retrieval-ladder.ts";
import { readRetryPolicy } from "./retrieval-retry-config.ts";
import type { RecipeSpec } from "./provider-recipe.ts";
import { activeRecipeFor, buildLadderDeps, createAdmissionGate } from "./retrieval-retry-run.ts";
import { maintenanceFenceActive } from "./maintenance/state.ts";
import { createUnitRuntimeControl } from "./runtime-control/index.ts";
import { runRevalidationCycle, type RevalidationSummary } from "./liveness-revalidation.ts";

/** Shared runtime-control identity of this lane (Task #761). Hosted by the scheduler module named in SCOPE_RUNTIME_MODULE when that is set; the pool's own admission governs the pool-run lane. */
export const LIVENESS_REVALIDATION_MODULE = "liveness-revalidation";

export async function runOnce(dbPath: string = runtimeDatabaseTarget(), runId: string = `revalidation-${Date.now().toString(36)}`): Promise<RevalidationSummary> {
  const db = new DbDriver(dbPath);
  try {
    const policy = await readRetryPolicy(db);
    const logPolicy = await readLoggingPolicy(db);
    const log = createLogger({ component: "liveness-revalidation-task", jobId: "retrieval-retry" });
    const ladderDeps = buildLadderDeps(policy, true);
    const recipeCache = new Map<string, { ref: { id: number; version: number }; spec: RecipeSpec } | null>();
    // Governed only when a host module key is handed over via SCOPE_RUNTIME_MODULE; the pool runs this lane in-process under its own admission.
    const host = process.env.SCOPE_RUNTIME_MODULE;
    const rc = host ? createUnitRuntimeControl({ moduleKey: LIVENESS_REVALIDATION_MODULE, hostModuleKey: host, dbPath, db, fenceActive: () => maintenanceFenceActive() }) : null;
    await rc?.start();
    const gate = rc ? createAdmissionGate(() => rc.admitted(), () => log.write({ runId, level: "INFO", event: "cycle.admission_closed", status: "info", step: "admission", metadata: {}, policy: logPolicy })) : null;
    try {
      return await runRevalidationCycle({
        db,
        shouldStop: gate ? () => gate() : undefined,
        beginUnit: rc ? async (postingId) => { const token = await rc.beginUnit(String(postingId)); return () => rc.endUnit(token); } : undefined,
        now: () => new Date(),
        retrieve: async (request) => {
          const recipe = await activeRecipeFor(db, request.retrievalUrl ?? request.posting.url, recipeCache);
          return retrieveJobContent(request, recipe ? { ...ladderDeps, recipe } : ladderDeps);
        },
        log: (level, event, metadata) => log.write({ runId, level, event, status: "info", step: event, metadata, policy: logPolicy }),
      });
    } finally {
      await rc?.concludeRun();
    }
  } finally {
    await db.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runOnce().then(
    (s) => console.log(JSON.stringify(s)),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
