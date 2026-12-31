import test from "node:test";
import assert from "node:assert/strict";
import { DbDriver, testSchemaName } from "../src/db/driver.ts";
import { gcTestSchemas, inspectTestSchemas } from "../src/db/schema-gc.ts";
import { createIsolatedPostgresDatabase } from "./support/postgres-database.ts";

test("test-schema GC is dry-run by default and deletes only canonical test schemas on apply", async () => {
  const isolated = await createIsolatedPostgresDatabase("schema-gc");
  const db = new DbDriver(isolated.url);
  try {
    const a = testSchemaName("gc-a");
    const b = testSchemaName("gc-b");
    await db.exec(`CREATE SCHEMA "${a}"; CREATE TABLE "${a}".x(id int); CREATE SCHEMA "${b}"; CREATE TABLE "${b}".x(id int)`);

    const dry = await gcTestSchemas(db);
    assert.deepEqual(dry.candidates, [a, b].sort());
    assert.equal(dry.deleted.length, 0);
    assert.equal(dry.crossDependenciesToPublic, 0);
    assert.deepEqual((await inspectTestSchemas(db)).schemas, [a, b].sort());

    const applied = await gcTestSchemas(db, { apply: true });
    assert.deepEqual(applied.deleted, [a, b].sort());
    assert.deepEqual((await inspectTestSchemas(db)).schemas, []);
  } finally {
    await db.close();
    await isolated.dispose();
  }
});
