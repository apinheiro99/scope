#!/usr/bin/env node
// src/migrate-database.ts — brings the database to the schema this build expects, then verifies it. One owner: the deploy runs it
// before the new container starts, so a refused migration leaves the running version untouched. Safe to repeat. Migrations only
// expand the schema: the previous image keeps working on it, which is what makes the rollback safe.
import { ensureAiQueueSchema } from "./ai-queue/migration.ts";
import { bootstrap } from "./db/bootstrap.ts";
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import { ensureGmailFilingSchema } from "./gmail-filing-migration.ts";
import { ensurePostingOwnedTimingSchema } from "./onboarding-throughput-migration.ts";
import { ensureSpecializedWorkerPoolsSchema } from "./onboarding-worker-pools-migration.ts";
import { ensureProviderRetryCapacitySchema } from "./provider-retry-capacity.ts";
import { ensureResumeMatchSchema } from "./resume-match/migration.ts";

const db = new DbDriver(runtimeDatabaseTarget());
try {
  await ensurePostingOwnedTimingSchema(db);
  await ensureProviderRetryCapacitySchema(db);
  await ensureSpecializedWorkerPoolsSchema(db);
  await ensureGmailFilingSchema(db);
  await ensureResumeMatchSchema(db);
  await ensureAiQueueSchema(db);
} finally {
  await db.close();
}
const { db: verified } = await bootstrap();
await verified.close();
console.log("database schema ready");
