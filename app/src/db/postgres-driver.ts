import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, TypeOverrides, types as pgTypes, type PoolClient, type PoolConfig, type QueryResultRow } from "pg";
import type { DbPort, SqlParam } from "./port.ts";


export function toPostgresSql(sql: string, expectedParams?: number): string {
  let out = "";
  let i = 0;
  let param = 0;
  let single = false;
  let double = false;
  let lineComment = false;
  let blockComment = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (lineComment) {
      out += ch;
      if (ch === "\n") lineComment = false;
      i++; continue;
    }
    if (blockComment) {
      out += ch;
      if (ch === "*" && next === "/") { out += next; i += 2; blockComment = false; }
      else i++;
      continue;
    }
    if (single) {
      out += ch;
      if (ch === "'" && next === "'") { out += next; i += 2; continue; }
      if (ch === "'") single = false;
      i++; continue;
    }
    if (double) {
      out += ch;
      if (ch === '"' && next === '"') { out += next; i += 2; continue; }
      if (ch === '"') double = false;
      i++; continue;
    }
    if (ch === "-" && next === "-") { out += ch + next; i += 2; lineComment = true; continue; }
    if (ch === "/" && next === "*") { out += ch + next; i += 2; blockComment = true; continue; }
    if (ch === "'") { out += ch; single = true; i++; continue; }
    if (ch === '"') { out += ch; double = true; i++; continue; }
    if (ch === "?") {
      param++;
      out += `$${param}`;
      i++; continue;
    }
    out += ch; i++;
  }
  if (expectedParams !== undefined && param !== expectedParams) {
    throw new Error(`PostgreSQL parameter marker mismatch: SQL has ${param} positional markers, params has ${expectedParams}`);
  }
  return out;
}

function scopePgTypes(): TypeOverrides {
  const t = new TypeOverrides();
  t.setTypeParser(pgTypes.builtins.INT8, (v) => Number(v));
  t.setTypeParser(pgTypes.builtins.BOOL, (v) => v === "t" ? 1 : 0);
  t.setTypeParser(pgTypes.builtins.TIMESTAMPTZ, (v) => new Date(v).toISOString());
  t.setTypeParser(pgTypes.builtins.TIMESTAMP, (v) => v);
  t.setTypeParser(pgTypes.builtins.JSONB, (v) => v);
  t.setTypeParser(pgTypes.builtins.JSON, (v) => v);
  return t;
}

export interface PostgresDriverOptions {
  connectionString: string;
  max?: number;
  connectionTimeoutMillis?: number;
  statementTimeoutMs?: number;
  idleInTransactionSessionTimeoutMs?: number;
  applicationName?: string;
}

type Queryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;

interface TxContext {
  client: PoolClient;
  savepointSeq: number;
}

function normalizeParam(value: SqlParam): unknown {
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) return Buffer.from(value);
  return value;
}

/** PostgreSQL implementation of the SCOPE async persistence boundary. */
export class PostgresDbDriver implements DbPort {
  private readonly pool: Pool;
  private readonly tx = new AsyncLocalStorage<TxContext>();

  constructor(options: PostgresDriverOptions, pool?: Pool) {
    if (!options.connectionString) throw new Error("PostgreSQL connectionString is required");
    const config: PoolConfig = {
      connectionString: options.connectionString,
      max: options.max ?? 10,
      connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
      application_name: options.applicationName ?? "scope",
      statement_timeout: options.statementTimeoutMs ?? 30_000,
      idle_in_transaction_session_timeout: options.idleInTransactionSessionTimeoutMs ?? 15_000,
      types: scopePgTypes(),
    };
    this.pool = pool ?? new Pool(config);
    // PostgreSQL maintenance may deliberately terminate idle clients while a database is replaced.
    // pg Pool re-emits those idle-client failures as an `error` event; without a listener Node treats it as fatal.
    // Query/transaction errors still reject their own promises normally; this listener only prevents an idle connection
    // killed by the canonical maintenance owner from crashing the whole service process.
    this.pool.on("error", () => {});
  }

  private queryable(): Queryable {
    return this.tx.getStore()?.client ?? this.pool;
  }

  async query<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const result = await this.queryable().query<QueryResultRow>(toPostgresSql(sql, params.length), params.map(normalizeParam));
    return result.rows as T[];
  }

  async exec(sql: string, params: SqlParam[] = []): Promise<void> {
    await this.queryable().query(toPostgresSql(sql, params.length), params.map(normalizeParam));
  }

  async transaction<T>(fn: (tx: DbPort) => Promise<T> | T): Promise<T> {
    const existing = this.tx.getStore();
    if (existing) {
      const name = `scope_sp_${++existing.savepointSeq}`;
      await existing.client.query(`SAVEPOINT ${name}`);
      try {
        const result = await fn(this);
        await existing.client.query(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        await existing.client.query(`ROLLBACK TO SAVEPOINT ${name}`);
        await existing.client.query(`RELEASE SAVEPOINT ${name}`);
        throw error;
      }
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      return await this.tx.run({ client, savepointSeq: 0 }, async () => {
        try {
          const result = await fn(this);
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      });
    } finally {
      client.release();
    }
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
