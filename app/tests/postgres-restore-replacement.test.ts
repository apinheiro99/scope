import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DbDriver } from "../src/db/driver.ts";
import { backupAndProvePostgres, restorePostgresDump, verifyPostgresAgainstManifest } from "../src/maintenance/postgres-backup.ts";
import { createIsolatedPostgresDatabase } from "./support/postgres-database.ts";

test("PostgreSQL restore replaces the whole database so post-backup objects cannot survive", async () => {
  const isolated = await createIsolatedPostgresDatabase("restore-replacement");
  const dir = await mkdtemp(join(tmpdir(), "scope-restore-replacement-"));
  const artifact = join(dir, "before.dump");
  try {
    let db = new DbDriver(isolated.url);
    await db.exec('CREATE TABLE restore_keep(id integer primary key); INSERT INTO restore_keep(id) VALUES(1)');
    await db.close();
    const proof = await backupAndProvePostgres(isolated.url, artifact);

    db = new DbDriver(isolated.url);
    await db.exec('CREATE TABLE post_backup_extra(id integer primary key); INSERT INTO post_backup_extra(id) VALUES(9)');
    await db.close();

    await restorePostgresDump(isolated.url, artifact);
    await verifyPostgresAgainstManifest(isolated.url, { rowCounts: proof.rowCounts, schemaSha256: proof.schemaSha256 });
    db = new DbDriver(isolated.url);
    try {
      const [extra] = await db.query<{ x: string | null }>("SELECT to_regclass('public.post_backup_extra')::text AS x");
      const [kept] = await db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM restore_keep');
      assert.equal(extra.x, null);
      assert.equal(kept.n, 1);
    } finally { await db.close(); }
  } finally {
    await isolated.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});


test("PostgreSQL restore recreates a missing target database during stale-restore recovery", async () => {
  const isolated = await createIsolatedPostgresDatabase("restore-missing-target");
  const dir = await mkdtemp(join(tmpdir(), "scope-restore-missing-"));
  const artifact = join(dir, "before.dump");
  try {
    let db = new DbDriver(isolated.url);
    await db.exec('CREATE TABLE restore_keep(id integer primary key); INSERT INTO restore_keep(id) VALUES(7)');
    await db.close();
    const proof = await backupAndProvePostgres(isolated.url, artifact);

    const { Pool } = await import("pg");
    const target = decodeURIComponent(new URL(isolated.url).pathname.replace(/^\//, ""));
    const adminUrl = new URL(isolated.url); adminUrl.pathname = "/postgres";
    const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
    try { await admin.query(`DROP DATABASE "${target.replaceAll('"', '""')}" WITH (FORCE)`); } finally { await admin.end(); }

    await restorePostgresDump(isolated.url, artifact);
    await verifyPostgresAgainstManifest(isolated.url, { rowCounts: proof.rowCounts, schemaSha256: proof.schemaSha256 });
    db = new DbDriver(isolated.url);
    try {
      const [row] = await db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM restore_keep');
      assert.equal(row.n, 1);
    } finally { await db.close(); }
  } finally {
    await isolated.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
