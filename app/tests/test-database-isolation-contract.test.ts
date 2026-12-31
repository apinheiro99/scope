import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createIsolatedPostgresDatabase } from "./support/postgres-database.ts";
import { assertTestDatabaseUrl } from "./support/database-target.ts";
import { DbDriver } from "../src/db/driver.ts";

test("local validators require explicit SCOPE_TEST_DATABASE_URL and never promote SCOPE_DATABASE_URL", async () => {
  for (const file of ["scripts/ci/local-validate.sh", "scripts/ci/local-validate-background.sh", "tests/support/hermetic-run-env.ts", "tests/run-suites.ts"]) {
    const src = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /SCOPE_TEST_DATABASE_URL\s*=.*SCOPE_DATABASE_URL|export\s+SCOPE_TEST_DATABASE_URL=.*SCOPE_DATABASE_URL|SCOPE_DATABASE_URL=\"\$SCOPE_TEST_DATABASE_URL\"/,
      `${file} must not promote the operational URL into test configuration`);
  }
});

test("canonical core runner strips SCOPE_DATABASE_URL before discovered suites execute", async () => {
  const src = await readFile(new URL("./run-suites.ts", import.meta.url), "utf8");
  assert.match(src, /delete process\.env\.SCOPE_DATABASE_URL/);
});

test("PostgreSQL integration suite owns a disposable physical database", async () => {
  const src = await readFile(new URL("./postgres-integration.test.ts", import.meta.url), "utf8");
  assert.match(src, /createIsolatedPostgresDatabase\("postgres-integration"\)/);
  assert.match(src, /disposeDatabase\?\.\(\)/);
  assert.doesNotMatch(src, /const url = process\.env\.SCOPE_DATABASE_URL/);
});

test("isolated PostgreSQL database is physically distinct and disposable", async () => {
  const isolated = await createIsolatedPostgresDatabase("isolation-contract");
  try {
    const target = assertTestDatabaseUrl(isolated.url, process.env.SCOPE_DATABASE_URL);
    assert.match(target.database, /^scope_t_/);
    const db = new DbDriver(isolated.url);
    try {
      const [row] = await db.query<{ db: string }>("SELECT current_database() AS db");
      assert.equal(row.db, target.database);
    } finally { await db.close(); }
  } finally { await isolated.dispose(); }
});
