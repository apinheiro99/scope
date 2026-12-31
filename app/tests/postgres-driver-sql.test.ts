import test from "node:test";
import assert from "node:assert/strict";
import { toPostgresSql } from "../src/db/postgres-driver.ts";
import { postgresRuntimeConfig } from "../src/db/postgres-config.ts";
import { DbDriver } from "../src/db/driver.ts";

test("toPostgresSql rewrites only positional parameter markers", () => {
  assert.equal(toPostgresSql("SELECT * FROM t WHERE a = ? AND b = ?", 2), "SELECT * FROM t WHERE a = $1 AND b = $2");
});

test("toPostgresSql ignores question marks inside strings, identifiers and comments", () => {
  const sql = `SELECT '?' AS q, "?" FROM t -- ?\nWHERE a = ? /* ? */ AND note = 'it''s ?'`;
  assert.equal(toPostgresSql(sql, 1), `SELECT '?' AS q, "?" FROM t -- ?\nWHERE a = $1 /* ? */ AND note = 'it''s ?'`);
});

test("toPostgresSql fails closed when markers and params disagree", () => {
  assert.throws(() => toPostgresSql("SELECT ?", 0), /marker mismatch/);
  assert.throws(() => toPostgresSql("SELECT 1", 1), /marker mismatch/);
});

test("postgresRuntimeConfig requires an explicit PostgreSQL target", () => {
  assert.throws(() => postgresRuntimeConfig({}), /SCOPE_DATABASE_URL is required/);
  assert.equal(postgresRuntimeConfig({ SCOPE_DATABASE_URL: "postgresql://u:p@localhost/scope" }).poolMax, 6);
  assert.equal(postgresRuntimeConfig({ SCOPE_DATABASE_URL: "/tmp/scope-pg" }).url, "/tmp/scope-pg");
});


test("test schema never falls through to public tables", async () => {
  const isolated = new DbDriver("test:search-path-no-public-fallback");
  try {
    await isolated.exec("DROP TABLE IF EXISTS isolation_probe_hidden");
    await isolated.exec("CREATE TABLE isolation_probe (id BIGINT PRIMARY KEY)");
    await isolated.exec("ALTER TABLE isolation_probe RENAME TO isolation_probe_hidden");
    const reg = (await isolated.query<{ r: string | null }>("SELECT to_regclass('isolation_probe') AS r"))[0]?.r ?? null;
    assert.equal(reg, null);
  } finally {
    await isolated.close();
  }
});
