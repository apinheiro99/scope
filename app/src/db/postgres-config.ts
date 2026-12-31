export interface PostgresRuntimeConfig {
  url: string;
  poolMax: number;
  statementTimeoutMs: number;
  idleInTransactionSessionTimeoutMs: number;
}

function positiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value == null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

export function postgresRuntimeConfig(env: NodeJS.ProcessEnv = process.env): PostgresRuntimeConfig {
  const url = env.SCOPE_DATABASE_URL?.trim();
  if (!url) throw new Error("SCOPE_DATABASE_URL is required for PostgreSQL runtime");
  if (!/^postgres(?:ql)?:\/\//i.test(url) && !url.startsWith("/")) {
    throw new Error("SCOPE_DATABASE_URL must be a PostgreSQL URL or Unix-socket connection string");
  }
  return {
    url,
    poolMax: positiveInt("SCOPE_DB_POOL_MAX", env.SCOPE_DB_POOL_MAX, 6),
    statementTimeoutMs: positiveInt("SCOPE_DB_STATEMENT_TIMEOUT_MS", env.SCOPE_DB_STATEMENT_TIMEOUT_MS, 30_000),
    idleInTransactionSessionTimeoutMs: positiveInt(
      "SCOPE_DB_IDLE_TX_TIMEOUT_MS",
      env.SCOPE_DB_IDLE_TX_TIMEOUT_MS,
      15_000,
    ),
  };
}
