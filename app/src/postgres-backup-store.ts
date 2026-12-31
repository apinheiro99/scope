// persistence-role: store — owns PostgreSQL backup verification reads through caller-provided database query boundaries
import { createHash } from "node:crypto";
import type { DbDriver } from "./db/driver.ts";

export interface PgQueryable {
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] } | T[]>;
}

export async function postgresTableRowCounts(db: DbDriver): Promise<Record<string, number>> {
  const tables = await db.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
  );
  const out: Record<string, number> = {};
  for (const { table_name } of tables) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table_name)) throw new Error(`unsafe table name from catalog: ${table_name}`);
    out[table_name] = Number((await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table_name}"`))[0]?.n ?? 0);
  }
  return out;
}

export async function postgresSchemaDigest(db: DbDriver): Promise<string> {
  const rows = await db.query<{ kind: string; name: string; definition: string }>(`
    SELECT 'table' AS kind, c.relname AS name,
           pg_get_userbyid(c.relowner) || '|' || c.relkind::text || '|' || COALESCE(obj_description(c.oid), '') AS definition
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
    UNION ALL
    SELECT 'index', indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL
    SELECT 'constraint', conname, pg_get_constraintdef(oid, true) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    UNION ALL
    SELECT 'trigger', tgname, pg_get_triggerdef(oid, true) FROM pg_trigger WHERE tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace) AND NOT tgisinternal
    ORDER BY 1, 2, 3`);
  return createHash("sha256").update(rows.map((r) => `${r.kind}|${r.name}|${r.definition}`).join("\n")).digest("hex");
}

export async function countUnvalidatedForeignKeys(db: DbDriver): Promise<number> {
  return Number((await db.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace AND NOT convalidated",
  ))[0]?.n ?? 0);
}

export async function terminateDatabaseBackends(pool: { query(sql: string, params?: unknown[]): Promise<unknown> }, database: string, exceptCurrent = false): Promise<void> {
  const current = exceptCurrent ? " AND pid <> pg_backend_pid()" : "";
  await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1${current}`, [database]);
}
