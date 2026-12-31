#!/usr/bin/env node
import { DbDriver, runtimeDatabaseTarget } from "../../src/db/driver.ts";
import { gcTestSchemas } from "../../src/db/schema-gc.ts";

const args = new Set(process.argv.slice(2));
if ([...args].some((a) => a !== "--apply")) {
  console.error("usage: node scripts/postgres/gc-test-schemas.ts [--apply]");
  process.exit(2);
}
const db = new DbDriver(runtimeDatabaseTarget());
try {
  const report = await gcTestSchemas(db, { apply: args.has("--apply") });
  console.log(JSON.stringify(report, null, 2));
} finally {
  await db.close();
}
