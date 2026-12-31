import assert from "node:assert/strict";
import test from "node:test";
import { runtimeDatabaseTarget } from "../src/db/driver.ts";

test("canonical runtime database fails closed without PostgreSQL", () => {
  assert.throws(
    () => runtimeDatabaseTarget("PostgreSQL test database", {}),
    /SCOPE_DATABASE_URL is required/,
  );
});

test("canonical runtime database uses explicit PostgreSQL URL", () => {
  const url = "postgresql://scope@example.invalid:5432/scope";
  assert.equal(runtimeDatabaseTarget("PostgreSQL test database", { SCOPE_DATABASE_URL: url }), url);
});

test("explicit isolated PostgreSQL targets remain available only under the test harness", () => {
  const target = "test:isolated";
  assert.equal(runtimeDatabaseTarget(target, { SCOPE_TEST_DATABASE_URL: "postgresql://scope@example.invalid:5432/scope_test" }), target);
});
