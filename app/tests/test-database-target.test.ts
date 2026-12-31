import test from "node:test";
import assert from "node:assert/strict";
import { assertTestDatabaseUrl, requireTestDatabaseUrl } from "./support/database-target.ts";

test("test database target accepts explicit dedicated SCOPE test databases", () => {
  assert.equal(assertTestDatabaseUrl("postgresql://u:p@127.0.0.1:5432/scope_test").database, "scope_test");
  assert.equal(assertTestDatabaseUrl("postgresql://u:p@postgres:5432/scope_ci").database, "scope_ci");
  assert.equal(assertTestDatabaseUrl("postgresql://u:p@127.0.0.1:5432/scope_t_postgres_1").database, "scope_t_postgres_1");
});

test("test database target rejects operational and arbitrary database names", () => {
  assert.throws(() => assertTestDatabaseUrl("postgresql://u:p@127.0.0.1:5432/scope"), /refusing non-test PostgreSQL database/);
  assert.throws(() => assertTestDatabaseUrl("postgresql://u:p@127.0.0.1:5432/postgres"), /refusing non-test PostgreSQL database/);
  assert.throws(() => assertTestDatabaseUrl(
    "postgresql://u:p@127.0.0.1:5432/scope_test",
    "postgresql://u:p@127.0.0.1:5432/scope_test",
  ), /refusing operational PostgreSQL database/);
});

test("test database target never falls back to SCOPE_DATABASE_URL", () => {
  assert.throws(() => requireTestDatabaseUrl({ SCOPE_DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/scope" }), /SCOPE_TEST_DATABASE_URL is required/);
});
