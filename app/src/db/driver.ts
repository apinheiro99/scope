import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresDbDriver } from "./postgres-driver.ts";
import { postgresRuntimeConfig } from "./postgres-config.ts";
import type { DbPort } from "./port.ts";
import { RETRIEVAL_RETRY_SEED, PROVIDER_ONBOARDING_SEED } from "./seeds.ts";
import { RUNTIME_SETTING_SEEDS } from "./runtime-setting-seeds.ts";

export type SqlParam = string | number | bigint | boolean | null | Date | Uint8Array;
export type DatabaseKind = "postgres";

export function postgresTarget(target: string): boolean {
  return /^postgres(?:ql)?:\/\//i.test(target) || target.startsWith("host=");
}

export function runtimeDatabaseTarget(testTarget?: string, env: NodeJS.ProcessEnv = process.env): string {
  const target = env.SCOPE_DATABASE_URL?.trim();
  if (target) return target;
  if (env.SCOPE_TEST_DATABASE_URL?.trim()) {
    return testTarget
      ?? env.SCOPE_DB?.trim()
      ?? env.SCOPE_TRACKER_DB?.trim()
      ?? `test:runtime:${process.pid}`;
  }
  throw new Error("SCOPE_DATABASE_URL is required");
}

export function testSchemaName(target: string): string {
  return `scope_test_${createHash("sha256").update(target).digest("hex").slice(0, 20)}`;
}


export async function dropTestSchema(baseUrl: string, target: string): Promise<void> {
  const schema = testSchemaName(target);
  const pool = new Pool({ connectionString: baseUrl, max: 1, application_name: "scope-tests-cleanup" });
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await pool.end();
  }
}

/** Every schema a test run creates, also through its child processes, carries this mark so the runner can remove them all. */
const testRunMark = (runId: string): string => `scope-test-run:${runId}`;

/** Suites open databases under random sandbox paths, so the runner cannot know the names: it removes by the run's mark. */
export async function dropTestRunSchemas(baseUrl: string, runId: string): Promise<void> {
  const pool = new Pool({ connectionString: baseUrl, max: 1, application_name: "scope-tests-cleanup" });
  try {
    const { rows } = await pool.query<{ nspname: string }>(
      "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'scope\\_test\\_%' AND obj_description(oid, 'pg_namespace') = $1",
      [testRunMark(runId)],
    );
    for (const { nspname } of rows) await pool.query(`DROP SCHEMA IF EXISTS "${nspname}" CASCADE`);
  } finally {
    await pool.end();
  }
}

export function testDatabaseConnectionString(base: string, target: string): string {
  const schema = testSchemaName(target);
  const url = new URL(base);
  url.searchParams.set("options", `-c search_path=${schema} -c max_parallel_workers_per_gather=0 -c max_parallel_maintenance_workers=0`);
  return url.toString();
}

async function initializeTestSchema(baseUrl: string, target: string): Promise<PostgresDbDriver> {
  const schema = testSchemaName(target);
  const pool = new Pool({ connectionString: baseUrl, max: 1, application_name: "scope-tests-bootstrap" });
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [schema]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    const runId = process.env.SCOPE_TEST_RUN_ID;
    if (runId) await client.query(`COMMENT ON SCHEMA "${schema}" IS ${client.escapeLiteral(testRunMark(runId))}`);
    const existing = await client.query(
      "SELECT to_regclass($1) AS relation",
      [`${schema}.adapter_families`],
    );
    if (!existing.rows[0]?.relation) {
      await client.query(`SET search_path TO "${schema}", public`);
      // Test schemas are created frequently and may be bootstrapped by subprocesses.
      // Disable parallel maintenance locally so CI's small /dev/shm cannot be exhausted by concurrent CREATE INDEX work.
      await client.query("SET max_parallel_maintenance_workers = 0; SET max_parallel_workers_per_gather = 0; SET maintenance_work_mem = '8MB'");
      const sql = await readFile(new URL("../../db/postgres/schema.sql", import.meta.url), "utf8");
      await client.query(sql);
      const now = new Date().toISOString();
      const runtimeSeeds = [
        ...Object.entries(RUNTIME_SETTING_SEEDS),
        ...RETRIEVAL_RETRY_SEED,
        ...PROVIDER_ONBOARDING_SEED,
        ["email_lookback_days", "7"],
        ["concurrency", "5"],
        ["log_retention_days", "7"],
        ["report_reservation_ttl", "4"],
        ["log_level", "info"],
        ["log_redaction_enabled", "true"],
      ] as const;
      for (const [key, value] of runtimeSeeds) {
        await client.query(
          "INSERT INTO runtime_settings(key,value,updated_at) VALUES($1,$2,$3) ON CONFLICT(key) DO NOTHING",
          [key, value, now],
        );
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext($1))", [schema]).catch(() => {});
    client.release();
    await pool.end();
  }
  const cfg = postgresRuntimeConfig({ ...process.env, SCOPE_DATABASE_URL: baseUrl });
  return new PostgresDbDriver({
    connectionString: testDatabaseConnectionString(baseUrl, target),
    max: cfg.poolMax,
    statementTimeoutMs: cfg.statementTimeoutMs,
    idleInTransactionSessionTimeoutMs: 0,
    applicationName: "scope-tests",
  });
}

let inMemoryTargetCounter = 0;

export class DbDriver implements DbPort {
  private readonly ready: Promise<PostgresDbDriver>;
  readonly kind: DatabaseKind = "postgres";

  constructor(target: string = runtimeDatabaseTarget()) {
    if (target === ":memory:") target = `:memory:${process.pid}:${++inMemoryTargetCounter}`;
    if (postgresTarget(target)) {
      const cfg = postgresRuntimeConfig({ ...process.env, SCOPE_DATABASE_URL: target });
      this.ready = Promise.resolve(new PostgresDbDriver({
        connectionString: cfg.url,
        max: cfg.poolMax,
        statementTimeoutMs: cfg.statementTimeoutMs,
        idleInTransactionSessionTimeoutMs: cfg.idleInTransactionSessionTimeoutMs,
      }));
      return;
    }

    const testBase = process.env.SCOPE_TEST_DATABASE_URL?.trim();
    if (!testBase) {
      throw new Error("DbDriver requires a PostgreSQL connection target");
    }
    this.ready = initializeTestSchema(testBase, target);
  }

  async query<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    return (await this.ready).query<T>(sql, params);
  }

  async exec(sql: string, params: SqlParam[] = []): Promise<void> {
    return (await this.ready).exec(sql, params);
  }

  async transaction<T>(fn: (tx: DbDriver) => Promise<T> | T): Promise<T> {
    const driver = await this.ready;
    return driver.transaction(() => fn(this));
  }

  async ping(): Promise<void> {
    return (await this.ready).ping();
  }

  async close(): Promise<void> {
    return (await this.ready).close();
  }
}
