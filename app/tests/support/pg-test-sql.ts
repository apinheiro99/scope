import type { DbDriver, SqlParam } from "../../src/db/driver.ts";

type Named = Record<string, SqlParam>;

function bind(sql: string, args: unknown[]): { sql: string; params: SqlParam[] } {
  if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) && !(args[0] instanceof Date) && !(args[0] instanceof Uint8Array)) {
    const named = args[0] as Named;
    const params: SqlParam[] = [];
    const converted = sql.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, (_m, key: string) => {
      if (!(key in named)) throw new Error(`missing named SQL parameter @${key}`);
      params.push(named[key]);
      return "?";
    });
    return { sql: converted, params };
  }
  return { sql, params: args as SqlParam[] };
}

export function pgStmt(db: DbDriver, sql: string) {
  return {
    async all(...args: unknown[]): Promise<any[]> {
      const q = bind(sql, args);
      return db.query(q.sql, q.params);
    },
    async get(...args: unknown[]): Promise<any | undefined> {
      const q = bind(sql, args);
      return (await db.query(q.sql, q.params))[0];
    },
    async run(...args: unknown[]): Promise<{ lastInsertRowid: number; changes: number }> {
      const q = bind(sql, args);
      const trimmed = q.sql.trim().replace(/;$/, "");
      if (/^insert\b/i.test(trimmed) && !/\breturning\b/i.test(trimmed)) {
        try {
          const rows = await db.query<{ id: number }>(`${trimmed} RETURNING id`, q.params);
          return { lastInsertRowid: Number(rows[0]?.id ?? 0), changes: rows.length };
        } catch (error: any) {
          // Tables without an id column still execute normally.
          if (error?.code !== "42703") throw error;
        }
      }
      if (/^(update|delete)\b/i.test(trimmed) && !/\breturning\b/i.test(trimmed)) {
        const rows = await db.query(`${trimmed} RETURNING 1 AS changed`, q.params);
        return { lastInsertRowid: 0, changes: rows.length };
      }
      await db.exec(q.sql, q.params);
      return { lastInsertRowid: 0, changes: 0 };
    },
  };
}

export async function pgColumns(db: DbDriver, table: string): Promise<{ name: string }[]> {
  return db.query<{ name: string }>(
    "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position",
    [table],
  );
}

export async function pgForeignKeyViolations(db: DbDriver): Promise<unknown[]> {
  return db.query(
    "SELECT conname FROM pg_constraint WHERE contype = 'f' AND connamespace = current_schema()::regnamespace AND NOT convalidated",
  );
}

export async function pgTableExists(db: DbDriver, table: string): Promise<boolean> {
  return (await db.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?",
    [table],
  )).length > 0;
}
