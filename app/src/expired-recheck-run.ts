#!/usr/bin/env node
// src/expired-recheck-run.ts — runs ONE cycle of the Expired recheck lane (Taiga SCOPE Task #664). Its own process and its own
// database connection: the onboarding pool runs it as its own maintenance lane (maintenance:expired-recheck), so a slow or rate-limited retry lane never delays it
// and it never delays the retry lanes.
import { fileURLToPath } from "node:url";
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import { createLogger, readLoggingPolicy } from "./logger.ts";
import { retrieveJobContent } from "./retrieval-ladder.ts";
import { readRetryPolicy } from "./retrieval-retry-config.ts";
import { activeRecipeFor, buildLadderDeps, createAdmissionGate } from "./retrieval-retry-run.ts";
import { runExpiredRecheckCycle, type RecheckSummary } from "./expired-recheck.ts";
import { runAutoDelete } from "./expired-auto-delete.ts";
import { maintenanceFenceActive } from "./maintenance/state.ts";
import { createUnitRuntimeControl } from "./runtime-control/index.ts";

/** Shared runtime-control identity of this lane (Task #760). It is hosted by the scheduler module named in SCOPE_RUNTIME_MODULE when that is set; the pool's own admission governs the pool-run lane. */
export const EXPIRED_RECHECK_MODULE = "expired-recheck";

export async function runOnce(dbPath: string = runtimeDatabaseTarget(), runId: string = `expired-recheck-${Date.now().toString(36)}`): Promise<RecheckSummary> {
  const db = new DbDriver(dbPath);
  try {
    const policy = await readRetryPolicy(db);
    const logPolicy = await readLoggingPolicy(db);
    const log = createLogger({ component: "expired-recheck-task", jobId: "retrieval-retry" });
    const ladderDeps = buildLadderDeps(policy, true);
    const recipeCache = new Map<string, Awaited<ReturnType<typeof activeRecipeFor>>>();
    // Governed only when a host module key is handed over via SCOPE_RUNTIME_MODULE; the pool runs this lane in-process under its own admission.
    const host = process.env.SCOPE_RUNTIME_MODULE;
    const rc = host ? createUnitRuntimeControl({ moduleKey: EXPIRED_RECHECK_MODULE, hostModuleKey: host, dbPath, db, fenceActive: () => maintenanceFenceActive() }) : null;
    await rc?.start();
    const gate = rc ? createAdmissionGate(() => rc.admitted(), () => log.write({ runId, level: "INFO", event: "cycle.admission_closed", status: "info", step: "admission", metadata: {}, policy: logPolicy })) : null;
    let summary: RecheckSummary;
    try {
      summary = await runExpiredRecheckCycle({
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
      // Governed auto-delete: tombstone first, then guarded delete, for rows at certainty >= 95 past the grace window.
      // After a Stop/lock this pass is not started either: it is new work, and the next admitted run does it.
      if (!rc || (await rc.admitted())) {
        const del = await runAutoDelete(db);
        log.write({ runId, level: "INFO", event: "expired_auto_delete.pass", status: "info", step: "auto_delete", metadata: { ...del, refused: del.refused.length }, policy: logPolicy });
      } else {
        log.write({ runId, level: "INFO", event: "expired_auto_delete.skipped_locked", status: "info", step: "auto_delete", metadata: {}, policy: logPolicy });
      }
      return summary;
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
