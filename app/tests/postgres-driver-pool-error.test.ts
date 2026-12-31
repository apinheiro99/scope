import test from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { DbDriver } from "../src/db/driver.ts";
import { createIsolatedPostgresDatabase } from "./support/postgres-database.ts";

test("idle PostgreSQL connections terminated by maintenance do not crash the driver process", async () => {
  const isolated = await createIsolatedPostgresDatabase("pool-termination");
  const db = new DbDriver(isolated.url);
  try {
    await db.ping(); // leave a client idle in the driver pool
    const parsed = new URL(isolated.url);
    const target = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
    parsed.pathname = "/postgres";
    const admin = new Pool({ connectionString: parsed.toString(), max: 1 });
    try {
      await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()", [target]);
    } finally { await admin.end(); }
    await new Promise((resolve) => setTimeout(resolve, 100));
    await db.ping(); // pool reconnects after the intentionally killed idle client
    assert.ok(true);
  } finally {
    await db.close().catch(() => {});
    await isolated.dispose();
  }
});
