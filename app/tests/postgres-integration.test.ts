import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { DbDriver } from "../src/db/driver.ts";
import { createIsolatedPostgresDatabase } from "./support/postgres-database.ts";
import { assertTestDatabaseUrl } from "./support/database-target.ts";
import { claimProviderLease, liveLeaseCount } from "../src/execution-lease.ts";
import { readProviderRetryCapacity } from "../src/provider-retry-capacity.ts";
import { resolveRetry, setCurrentMethod, yieldRetry } from "../src/retrieval-retry-store.ts";
import { postgresSchemaDigest } from "../src/maintenance/postgres-backup.ts";
import { loadOrCreateDek } from "../src/db/bootstrap.ts";
import { enqueueIntakeItems, claimIntakeItems, completeIntakeItem, getIntakeItem } from "../src/intake-queue-store.ts";
// @ts-expect-error no .d.ts for the legacy .mjs registry module
import * as sourceRegistry from "../lib/source-registry.ts";
// @ts-expect-error no .d.ts for the legacy .mjs store module
import { claimNumber, getReservation, releaseNumber } from "../lib/report-reservation-store.mjs";

let url: string | null = null;
let disposeDatabase: (() => Promise<void>) | null = null;

before(async () => {
  const isolated = await createIsolatedPostgresDatabase("postgres-integration");
  assertTestDatabaseUrl(isolated.url, process.env.SCOPE_DATABASE_URL);
  url = isolated.url;
  disposeDatabase = isolated.dispose;
});

after(async () => {
  await disposeDatabase?.();
});

async function withDrivers<T>(fn: (a: DbDriver, b: DbDriver) => Promise<T>): Promise<T> {
  if (!url) throw new Error("isolated PostgreSQL integration database was not initialized");
  const a = new DbDriver(url); const b = new DbDriver(url);
  try { return await fn(a, b); } finally { await a.close(); await b.close(); }
}

test("PostgreSQL canonical schema applies with pgvector and preserves the DbDriver contract", async () => {
  await withDrivers(async (db) => {
    await db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await db.exec(await readFile(new URL("../db/postgres/schema.sql", import.meta.url), "utf8"));
    const vector = (await db.query<{ extversion: string }>("SELECT extversion FROM pg_extension WHERE extname='vector'"))[0];
    assert.ok(vector?.extversion);
    const schemaDigest = await postgresSchemaDigest(db);
    assert.match(schemaDigest, /^[a-f0-9]{64}$/);

    const now = "2026-11-29T21:00:00.000Z";
    const [row] = await db.query<{ id: number; active: number; at: string }>(
      "INSERT INTO dek_registry(version,wrapped_dek,iv,auth_tag,active,created_at) VALUES(?,?,?,?,?,?) RETURNING version AS id,active,created_at AS at",
      [99, new Uint8Array([1,2,3]), new Uint8Array([4,5]), new Uint8Array([6,7]), true, now],
    );
    assert.equal(row.active, 1);
    assert.equal(row.at, now);
    await db.exec("DELETE FROM dek_registry WHERE version = ?", [row.id]);

    const masterKey = randomBytes(32);
    const firstDek = await loadOrCreateDek(db, masterKey, "/tmp/scope-ci-master-key");
    const secondDek = await loadOrCreateDek(db, masterKey, "/tmp/scope-ci-master-key");
    assert.equal(firstDek.version, 1);
    assert.deepEqual(secondDek.dek, firstDek.dek);

    await assert.rejects(db.transaction(async (tx) => {
      await tx.exec("INSERT INTO companies(name,created_at) VALUES(?,?)", ["tx-outer", now]);
      await tx.transaction(async (nested) => {
        await nested.exec("INSERT INTO companies(name,created_at) VALUES(?,?)", ["tx-inner", now]);
        throw new Error("rollback nested");
      });
    }));
    assert.equal((await db.query("SELECT 1 FROM companies WHERE name IN ('tx-outer','tx-inner')")).length, 0);
  });
});

test("PostgreSQL provider lease concurrency is enforced across physical connections", async () => {
  await withDrivers(async (a, b) => {
    const now = "2026-11-29T21:30:00.000Z"; const provider = "ci.example.org";
    const ids: number[] = [];
    for (let i=0;i<2;i++) {
      const [p] = await a.query<{ id: number }>("INSERT INTO postings(title,created_at,updated_at) VALUES(?,?,?) RETURNING id", [`ci-${i}`,now,now]);
      ids.push(p.id);
      await a.exec("INSERT INTO retrieval_retries(posting_id,provider,status,failure_class,next_retry_at,first_attempt_at,created_at,updated_at) VALUES(?,?,'pending','network',?,?,?,?)", [p.id,provider,now,now,now,now]);
    }
    await readProviderRetryCapacity(a, provider, 1, now);
    const claims = await Promise.all([
      claimProviderLease(a,{postingId:ids[0],provider,owner:"a",now,concurrency:1}),
      claimProviderLease(b,{postingId:ids[1],provider,owner:"b",now,concurrency:1}),
    ]);
    assert.equal(claims.filter((x)=>x.claimed).length,1);
    assert.equal(await liveLeaseCount(a,provider,now),1);
  });
});

test("PostgreSQL retry writes fence by lease owner without untyped NULL sentinel parameters", async () => {
  await withDrivers(async (db) => {
    const now = "2026-11-29T22:00:00.000Z";
    const [posting] = await db.query<{ id: number }>("INSERT INTO postings(title,created_at,updated_at) VALUES(?,?,?) RETURNING id", ["ci-fenced-retry",now,now]);
    await db.exec(
      "INSERT INTO retrieval_retries(posting_id,provider,status,failure_class,next_retry_at,first_attempt_at,created_at,updated_at,lease_owner,lease_expires_at) VALUES(?,?,'pending','network',?,?,?,?,?,?)",
      [posting.id,"ci-fenced.example.org",now,now,now,now,"owner-a","2026-11-29T22:05:00.000Z"],
    );
    assert.equal(await setCurrentMethod(db, posting.id, "structured", now, "owner-a"), true);
    assert.equal(await yieldRetry(db, posting.id, { nextRetryAt: "2026-11-29T22:01:00.000Z", resume: { stage: "html" }, now, leaseOwner: "owner-a" }), true);
    assert.equal(await setCurrentMethod(db, posting.id, "html", now), true);
    assert.equal(await resolveRetry(db, posting.id), true);
    await db.exec("DELETE FROM postings WHERE id = ?", [posting.id]);
  });
});

test("PostgreSQL intake queue claims are disjoint across concurrent workers and recover expired leases", async () => {
  if (!url) throw new Error("isolated PostgreSQL integration database was not initialized");
  const seed = new DbDriver(url);
  const workers = Array.from({ length: 4 }, () => new DbDriver(url));
  const prefix = `pg-ci-intake-${Date.now()}-`;
  const now = new Date("2026-11-30T18:00:00.000Z");
  try {
    const total = 200;
    await enqueueIntakeItems(seed, Array.from({ length: total }, (_, i) => ({
      sourceKind: "email" as const,
      originRef: `${prefix}${i}`,
      providerHint: "ci.example.org",
      collector: "postgres-ci@1",
      contentType: "text/plain",
      payload: `payload-${i}`,
    })), now);

    const drain = async (db: DbDriver, owner: string) => {
      const ids: number[] = [];
      for (;;) {
        const batch = await claimIntakeItems(db, { owner, limit: 5, leaseMs: 60_000, now, originRefPrefix: prefix });
        if (batch.length === 0) break;
        for (const item of batch) {
          ids.push(item.intakeId);
          await completeIntakeItem(db, item.intakeId, owner, { status: "success", extractionStatus: "ok" }, now);
        }
      }
      return ids;
    };
    const claimed = (await Promise.all(workers.map((db, i) => drain(db, `worker-${i}`)))).flat();
    assert.equal(claimed.length, total);
    assert.equal(new Set(claimed).size, total);

    const crashRef = `${prefix}crash`;
    const [crashItem] = await enqueueIntakeItems(seed, [{
      sourceKind: "email",
      originRef: crashRef,
      providerHint: "ci.example.org",
      collector: "postgres-ci@1",
      contentType: "text/plain",
      payload: "crash",
    }], now);
    const firstClaim = await claimIntakeItems(workers[0], { owner: "dead-worker", limit: 1, leaseMs: 1_000, now, originRefPrefix: crashRef });
    assert.equal(firstClaim[0]?.intakeId, crashItem.item.intakeId);
    const recovered = await claimIntakeItems(workers[1], { owner: "survivor", limit: 1, leaseMs: 1_000, now: new Date(now.getTime() + 2_000), originRefPrefix: crashRef });
    assert.equal(recovered[0]?.intakeId, crashItem.item.intakeId);
    assert.equal(recovered[0]?.attempts, 2);
    assert.equal((await getIntakeItem(seed, crashItem.item.intakeId))?.leaseOwner, "survivor");
  } finally {
    await seed.exec("DELETE FROM intake_items WHERE origin_ref LIKE ?", [`${prefix}%`]).catch(() => {});
    await Promise.all(workers.map((db) => db.close()));
    await seed.close();
  }
});

test("PostgreSQL source registry upsert preserves identity and refreshes last_seen_at", async () => {
  await withDrivers(async (db) => {
    const now = "2026-11-30T19:00:00.000Z";
    const [company] = await db.query<{ id: number }>("INSERT INTO companies(name,created_at) VALUES(?,?) RETURNING id", [`pg-ci-source-${Date.now()}`, now]);
    const clockA = { nowIso: () => now };
    const first = await sourceRegistry.upsertSourceAsync(db, {
      companyId: company.id, provider: "greenhouse", boardIdentifier: null, endpoint: "https://example.test", careersUrl: "https://example.test/jobs",
      discoveryMethod: "gmail", discoverySignal: "gmail-link", discoveryEvidence: "https://example.test/jobs",
    }, clockA);
    const later = "2026-11-30T19:05:00.000Z";
    const second = await sourceRegistry.upsertSourceAsync(db, {
      companyId: company.id, provider: "greenhouse", boardIdentifier: null, endpoint: "https://ignored.test", careersUrl: "https://ignored.test/jobs",
      discoveryMethod: "gmail",
    }, { nowIso: () => later });
    assert.equal(second.id, first.id);
    assert.equal(second.created, false);
    const rows = await db.query<{ n: number; last_seen_at: string }>("SELECT COUNT(*)::bigint AS n, MAX(last_seen_at) AS last_seen_at FROM sources WHERE company_id = ?", [company.id]);
    assert.equal(rows[0].n, 1);
    assert.equal(rows[0].last_seen_at, later);
    await db.exec("DELETE FROM sources WHERE company_id = ?", [company.id]);
    await db.exec("DELETE FROM companies WHERE id = ?", [company.id]);
  });
});


test("PostgreSQL report reservation claim is atomic across physical connections", async () => {
  await withDrivers(async (a, b) => {
    const num = 900_000_000 + Math.floor(Date.now() / 1000) % 10_000_000;
    await a.exec("DELETE FROM report_reservations WHERE report_num = ?", [num]);
    const [first, second] = await Promise.all([
      claimNumber(a, num, { token: "pg-a", pid: 1001 }),
      claimNumber(b, num, { token: "pg-b", pid: 1002 }),
    ]);
    assert.equal(Number(first) + Number(second), 1);
    const row = await getReservation(a, num);
    assert.ok(row?.token === "pg-a" || row?.token === "pg-b");
    assert.equal(await releaseNumber(a, num, { token: row.token }), true);
    assert.equal(await getReservation(a, num), null);
  });
});

