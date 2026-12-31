import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { Pool } from "pg";
import { DbDriver } from "../db/driver.ts";
import { countUnvalidatedForeignKeys, postgresSchemaDigest, postgresTableRowCounts, terminateDatabaseBackends } from "../postgres-backup-store.ts";
export { postgresSchemaDigest, postgresTableRowCounts } from "../postgres-backup-store.ts";

const execFileAsync = promisify(execFile);

export interface PostgresTools {
  pgDump: string;
  pgRestore: string;
}

export const postgresToolsFromEnv = (env: NodeJS.ProcessEnv = process.env): PostgresTools => ({
  pgDump: env.SCOPE_PG_DUMP_BIN || "pg_dump",
  pgRestore: env.SCOPE_PG_RESTORE_BIN || "pg_restore",
});

export interface PostgresBackupProof {
  artifact: string;
  sizeBytes: number;
  sha256: string;
  rowCounts: Record<string, number>;
  restoredRowCounts: Record<string, number>;
  tables: number;
  schemaSha256: string;
}

function safeDatabaseLabel(connectionString: string): string {
  const u = new URL(connectionString);
  return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}/${u.pathname.replace(/^\//, "")}`;
}

async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const s = createReadStream(file);
    s.on("data", (chunk) => h.update(chunk));
    s.on("error", reject);
    s.on("end", resolve);
  });
  return h.digest("hex");
}

export async function createPostgresDump(connectionString: string, artifact: string, tools: PostgresTools = postgresToolsFromEnv()): Promise<void> {
  mkdirSync(path.dirname(artifact), { recursive: true, mode: 0o700 });
  const partial = `${artifact}.${process.pid}.partial`;
  rmSync(partial, { force: true });
  try {
    await execFileAsync(tools.pgDump, ["--format=custom", "--compress=6", "--no-owner", "--no-privileges", `--file=${partial}`, connectionString], { maxBuffer: 1024 * 1024 });
    if (!existsSync(partial) || statSync(partial).size === 0) throw new Error("pg_dump produced no artifact");
    // pg_restore --list parses the complete archive and fails closed on a damaged/truncated custom-format file.
    await execFileAsync(tools.pgRestore, ["--list", partial], { maxBuffer: 16 * 1024 * 1024 });
    rmSync(artifact, { force: true });
    await import("node:fs/promises").then((fs) => fs.rename(partial, artifact));
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

function adminUrl(connectionString: string): { admin: string; targetDb: string } {
  const u = new URL(connectionString);
  const targetDb = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!targetDb) throw new Error("PostgreSQL URL must include a database name");
  u.pathname = "/postgres";
  return { admin: u.toString(), targetDb };
}

export async function provePostgresRestore(
  connectionString: string,
  artifact: string,
  expected: Record<string, number>,
  tools: PostgresTools = postgresToolsFromEnv(),
): Promise<Record<string, number>> {
  const { admin } = adminUrl(connectionString);
  const scratch = `scope_restore_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
  const pool = new Pool({ connectionString: admin, max: 1 });
  try {
    await pool.query(`CREATE DATABASE "${scratch}"`);
    const u = new URL(connectionString); u.pathname = `/${scratch}`;
    try {
      await execFileAsync(tools.pgRestore, ["--no-owner", "--no-privileges", "--exit-on-error", `--dbname=${u.toString()}`, artifact], { maxBuffer: 8 * 1024 * 1024 });
      const restored = new DbDriver(u.toString());
      try {
        const actual = await postgresTableRowCounts(restored);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("scratch restore row counts differ from source");
        const unvalidated = await countUnvalidatedForeignKeys(restored);
        if (unvalidated !== 0) throw new Error(`scratch restore has ${unvalidated} unvalidated foreign keys`);
        return actual;
      } finally { await restored.close(); }
    } finally {
      let remaining = 0;
      for (let attempt = 0; attempt < 20; attempt++) {
        const rows = await pool.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM pg_stat_activity WHERE datname = $1", [scratch]);
        remaining = Number(rows.rows[0]?.n ?? 0);
        if (remaining === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (remaining > 0) await terminateDatabaseBackends(pool, scratch);
      await pool.query(`DROP DATABASE IF EXISTS "${scratch}"`);
    }
  } finally { await pool.end(); }
}

export async function backupAndProvePostgres(
  connectionString: string,
  artifact: string,
  tools: PostgresTools = postgresToolsFromEnv(),
): Promise<PostgresBackupProof> {
  const source = new DbDriver(connectionString);
  let rowCounts: Record<string, number>;
  let schemaSha256: string;
  try { rowCounts = await postgresTableRowCounts(source); schemaSha256 = await postgresSchemaDigest(source); } finally { await source.close(); }
  await createPostgresDump(connectionString, artifact, tools);
  const restoredRowCounts = await provePostgresRestore(connectionString, artifact, rowCounts, tools);
  return {
    artifact,
    sizeBytes: statSync(artifact).size,
    sha256: await sha256File(artifact),
    rowCounts,
    restoredRowCounts,
    tables: Object.keys(rowCounts).length,
    schemaSha256,
  };
}

export { safeDatabaseLabel };

export async function validatePostgresArchive(artifact: string, tools: PostgresTools = postgresToolsFromEnv()): Promise<void> {
  if (!existsSync(artifact) || statSync(artifact).size === 0) throw new Error(`PostgreSQL backup artifact is missing or empty: ${artifact}`);
  await execFileAsync(tools.pgRestore, ["--list", artifact], { maxBuffer: 16 * 1024 * 1024 });
}

const quoteIdent = (value: string): string => `"${value.replaceAll('"', '""')}"`;

/** Restore into a physically clean target database. `pg_restore --clean` is insufficient for rollback to an older schema because
 * objects introduced after the backup are absent from the archive and therefore survive. The maintenance owner already holds the
 * global fence and rescue backup; recreating the database makes the archive the whole truth and the outer restore flow can roll back
 * from the rescue archive on any failure. */
export async function restorePostgresDump(connectionString: string, artifact: string, tools: PostgresTools = postgresToolsFromEnv()): Promise<void> {
  await validatePostgresArchive(artifact, tools);
  const { admin, targetDb } = adminUrl(connectionString);
  if (targetDb === "postgres" || targetDb === "template0" || targetDb === "template1") throw new Error(`refusing to replace PostgreSQL system database ${targetDb}`);
  const adminPool = new Pool({ connectionString: admin, max: 1 });
  try {
    const parsed = new URL(connectionString);
    const fallbackOwner = decodeURIComponent(parsed.username);
    if (!fallbackOwner) throw new Error("PostgreSQL URL must include a database owner/user");
    const ownerRow = await adminPool.query<{ owner: string }>("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=$1", [targetDb]);
    const exists = ownerRow.rows.length > 0;
    const owner = ownerRow.rows[0]?.owner ?? fallbackOwner;
    if (exists) {
      await terminateDatabaseBackends(adminPool, targetDb, true);
      await adminPool.query(`DROP DATABASE ${quoteIdent(targetDb)} WITH (FORCE)`);
    }
    await adminPool.query(`CREATE DATABASE ${quoteIdent(targetDb)} OWNER ${quoteIdent(owner)}`);
  } finally { await adminPool.end(); }
  await execFileAsync(
    tools.pgRestore,
    ["--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction", `--dbname=${connectionString}`, artifact],
    { maxBuffer: 16 * 1024 * 1024 },
  );
}

export async function verifyPostgresAgainstManifest(
  connectionString: string,
  expected: { rowCounts: Record<string, number>; schemaSha256: string },
): Promise<void> {
  const db = new DbDriver(connectionString);
  try {
    const [counts, digest, unvalidated] = await Promise.all([
      postgresTableRowCounts(db),
      postgresSchemaDigest(db),
      countUnvalidatedForeignKeys(db).then((n) => [{ n }]),
    ]);
    if (JSON.stringify(counts) !== JSON.stringify(expected.rowCounts)) throw new Error("restored PostgreSQL row counts differ from manifest");
    if (digest !== expected.schemaSha256) throw new Error("restored PostgreSQL schema digest differs from manifest");
    if (Number(unvalidated[0]?.n ?? 0) !== 0) throw new Error("restored PostgreSQL contains unvalidated foreign keys");
  } finally { await db.close(); }
}
