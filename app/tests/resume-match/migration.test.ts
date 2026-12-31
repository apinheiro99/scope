// A database that never had the resume tables is built in an empty schema, inside a transaction that is rolled back.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { DbDriver, dropTestSchema } from "../../src/db/driver.ts";
import { CURRENT_SCHEMA_VERSION } from "../../src/db/seeds.ts";
import { ensureAiQueueSchema } from "../../src/ai-queue/migration.ts";
import { ensureGmailFilingSchema } from "../../src/gmail-filing-migration.ts";
import { ensureResumeMatchSchema } from "../../src/resume-match/migration.ts";
import { ResumeStore } from "../../src/resume-match/resume-store.ts";

const target = path.join(tmpdir(), `resume-migration-${process.pid}.db`);
const db = new DbDriver(target);
after(async () => {
  await db.close();
  await dropTestSchema(process.env.SCOPE_TEST_DATABASE_URL!, target);
});

class RollBack extends Error {}

async function withDatabaseAt(version: number, check: (tx: DbDriver) => Promise<void>): Promise<void> {
  await assert.rejects(db.transaction(async (tx) => {
    await tx.exec("CREATE SCHEMA before_resume_match");
    await tx.exec("SET LOCAL search_path TO before_resume_match");
    await tx.exec("CREATE TABLE postings (id BIGINT PRIMARY KEY)");
    await tx.exec("CREATE TABLE db_migrations (version BIGINT PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL)");
    await tx.exec("INSERT INTO db_migrations SELECT v, 'earlier', CURRENT_TIMESTAMP FROM generate_series(1, ?::int) v", [version]);
    await check(tx);
    throw new RollBack();
  }), RollBack);
}

const versionsFrom80 = async (tx: DbDriver) =>
  (await tx.query<{ version: number }>("SELECT version FROM db_migrations WHERE version >= 80 ORDER BY version")).map((row) => Number(row.version));

for (const start of [80, 81]) {
  test(`a database at version ${start} reaches the current version and can hold resumes`, () => withDatabaseAt(start, async (tx) => {
    await ensureResumeMatchSchema(tx);
    await ensureResumeMatchSchema(tx);
    await ensureAiQueueSchema(tx);
    await ensureAiQueueSchema(tx);
    assert.equal(Math.max(...await versionsFrom80(tx)), CURRENT_SCHEMA_VERSION);
    await ensureGmailFilingSchema(tx);
    assert.deepEqual(await versionsFrom80(tx), [80, 81, 82, 83]);
    await new ResumeStore(tx).create("Main", "Python");
    assert.equal((await new ResumeStore(tx).active())?.name, "Main");
  }));
}
