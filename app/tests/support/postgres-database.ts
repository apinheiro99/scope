import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { DbDriver } from "../../src/db/driver.ts";
import { requireTestDatabaseUrl } from "./database-target.ts";

let counter = 0;

function requiredBase(): string {
  return requireTestDatabaseUrl().url;
}

function safeName(label: string): string {
  const stem = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 30) || "scope";
  return `scope_t_${stem}_${process.pid}_${++counter}`;
}

export async function createIsolatedPostgresDatabase(label = "test"): Promise<{
  url: string;
  name: string;
  dispose(): Promise<void>;
}> {
  const base = new URL(requiredBase());
  const admin = new URL(base);
  admin.pathname = "/postgres";
  admin.search = "";
  const name = safeName(label);
  const pool = new Pool({ connectionString: admin.toString(), max: 1, application_name: "scope-test-db-admin" });
  try {
    await pool.query(`CREATE DATABASE "${name}"`);
  } finally {
    await pool.end();
  }

  const target = new URL(base);
  target.pathname = `/${name}`;
  target.search = "";
  const driver = new DbDriver(target.toString());
  try {
    const schema = await readFile(new URL("../../db/postgres/schema.sql", import.meta.url), "utf8");
    await driver.exec(schema);
  } catch (error) {
    await driver.close().catch(() => {});
    await dropDatabase(admin.toString(), name).catch(() => {});
    throw error;
  }
  await driver.close();

  return {
    url: target.toString(),
    name,
    dispose: () => dropDatabase(admin.toString(), name),
  };
}

async function dropDatabase(adminUrl: string, name: string): Promise<void> {
  const pool = new Pool({ connectionString: adminUrl, max: 1, application_name: "scope-test-db-admin" });
  try {
    await pool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await pool.end();
  }
}
