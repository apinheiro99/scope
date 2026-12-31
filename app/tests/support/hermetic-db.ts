// PostgreSQL-backed hermetic test database namespace.
import { createSandbox, releaseSandbox } from "../helpers.mjs";
import { DbDriver, dropTestSchema, testDatabaseConnectionString } from "../../src/db/driver.ts";
import { requireTestDatabaseUrl } from "./database-target.ts";
import { assertThrowawayPrivateDir } from "./private-dir.ts";

export interface HermeticDb {
  dir: string;
  path: string;
  env: Record<string, string>;
  dispose(): Promise<void>;
}

function baseUrl(): string {
  return requireTestDatabaseUrl().url;
}

export function hermeticEnv(
  db: HermeticDb,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env = { ...process.env, ...db.env, ...extra };
  assertThrowawayPrivateDir(env);
  return env;
}

export function createHermeticDb(opts: { prefix?: string } = {}): HermeticDb {
  const dir = createSandbox(opts.prefix ?? "scope-hermetic-pg-");
  const path = `test:${dir}`;
  const base = baseUrl();
  return {
    dir,
    path,
    env: {
      SCOPE_TEST_DATABASE_URL: base,
      SCOPE_DATABASE_URL: testDatabaseConnectionString(base, path),
      SCOPE_DB: testDatabaseConnectionString(base, path),
    },
    dispose: async () => {
      try { await dropTestSchema(base, path); } finally { releaseSandbox(dir); }
    },
  };
}

export async function withHermeticDb<T>(
  fn: (db: HermeticDb) => T | Promise<T>,
  opts: Parameters<typeof createHermeticDb>[0] = {},
): Promise<T> {
  const db = createHermeticDb(opts);
  const handle = new DbDriver(db.path);
  try {
    await handle.ping();
    return await fn(db);
  } finally {
    await handle.close();
    await db.dispose();
  }
}
