// Canonical safety owner for PostgreSQL test targets (STD-0004 / STD-0006).
// Test code must name a test database explicitly; the operational URL is never promoted into test configuration.

const TEST_DATABASE_NAME_RE = /^scope_(?:test|ci|t)(?:_|$)/;

export interface TestDatabaseTarget {
  url: string;
  database: string;
}

function parsePostgresUrl(raw: string, label: string): URL {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error(`${label} must be a PostgreSQL URL`); }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error(`${label} must be a PostgreSQL URL`);
  }
  return url;
}

function databaseName(url: URL): string {
  return decodeURIComponent(url.pathname.replace(/^\//, ""));
}

export function assertTestDatabaseUrl(raw: string, operationalRaw?: string | null): TestDatabaseTarget {
  const test = parsePostgresUrl(raw.trim(), "SCOPE_TEST_DATABASE_URL");
  const database = databaseName(test);
  if (!TEST_DATABASE_NAME_RE.test(database)) {
    throw new Error(`refusing non-test PostgreSQL database "${database || "<empty>"}"; expected scope_test*, scope_ci*, or scope_t*`);
  }

  if (operationalRaw?.trim()) {
    const operational = parsePostgresUrl(operationalRaw.trim(), "SCOPE_DATABASE_URL");
    const sameServer = test.hostname === operational.hostname && test.port === operational.port;
    if (sameServer && database === databaseName(operational)) {
      throw new Error(`refusing operational PostgreSQL database "${database}" as a test target`);
    }
  }
  return { url: test.toString(), database };
}

export function requireTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): TestDatabaseTarget {
  const raw = env.SCOPE_TEST_DATABASE_URL?.trim();
  if (!raw) throw new Error("SCOPE_TEST_DATABASE_URL is required; operational SCOPE_DATABASE_URL is never a test fallback");
  return assertTestDatabaseUrl(raw, env.SCOPE_DATABASE_URL);
}
