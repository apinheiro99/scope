// tests/intake-queue-store.test.ts — Taiga SCOPE Story #190 / Task #209 (Epic #186,
// ADR-0043 arrows A1-A3): migration v21 (`intake_items`) and src/intake-queue-store.ts.
// Proves idempotent enqueue, atomic batch hand-over, claim under a lease, guarded
// completion, retry/backoff/exhaustion and lease recovery. PostgreSQL cross-worker
// concurrency is covered in tests/postgres-integration.test.ts. Runs only on throw-away databases in an OS temp sandbox; never
// opens the operational DB.
import { join } from 'node:path';
import { pass, fail, createSandbox, releaseSandbox } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import {
  enqueueIntakeItem, enqueueIntakeItems, claimIntakeItems, completeIntakeItem, getIntakeItem,
  getIntakeItemByKey, countIntakeItemsByStatus, retryDelayMs, DEFAULT_MAX_ATTEMPTS,
  type NewIntakeItem,
} from '../src/intake-queue-store.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const sandbox = createSandbox('scope-intake-queue-');
const T0 = new Date('2026-10-10T12:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

const mail = (ref: string, extra: Partial<NewIntakeItem> = {}): NewIntakeItem => ({
  sourceKind: 'email', originRef: ref, providerHint: 'alerts.example.com', collector: 'gmail-intake@1',
  contentType: 'text/html', payload: `<p>${ref}</p>`, ...extra,
});

async function freshDb(name: string): Promise<DbDriver> {
  const db = new DbDriver(join(sandbox, name));
  return db;
}

async function rejects(fn: () => Promise<unknown>): Promise<boolean> {
  try { await fn(); return false; } catch { return true; }
}

try {
  console.log('\nsrc/intake-queue-store.ts — Unified Intake Queue (Story #190)');

  // ── canonical PostgreSQL baseline ───────────────────────────────────────────
  const db = await freshDb('queue.db');
  const version = Number((await db.query<{ version: number }>('SELECT MAX(version) AS version FROM db_migrations'))[0]?.version ?? 0);
  check(version >= 77, 'canonical PostgreSQL baseline is installed');
  const indexes = (await db.query<{ name: string }>("SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'intake_items'")).map((r) => r.name);
  check(indexes.includes('idx_intake_items_status_next') && indexes.includes('idx_intake_items_lease'), 'claim and recovery indexes exist');
  check(await rejects(() => enqueueIntakeItem(db, mail('x', { sourceKind: 'rss' as never }))), 'CHECK rejects an unknown source_kind');
  check(await rejects(() => db.exec("INSERT INTO intake_items (source_kind, origin_ref, collector, collected_at, content_type, payload_hash, status, created_at, updated_at) VALUES ('ats','s','c','t','t','h','done','t','t')")), 'CHECK rejects a status outside the registry vocabulary');

  // ── idempotent enqueue ─────────────────────────────────────────────────────
  const first = await enqueueIntakeItem(db, mail('msg-1'), T0);
  const second = await enqueueIntakeItem(db, mail('msg-1', { payload: '<p>changed</p>' }), at(1000));
  check(first.created && !second.created, 're-collecting the same (source_kind, origin_ref) is a no-op (created=false)');
  check(second.item.intakeId === first.item.intakeId && second.item.payload === '<p>msg-1</p>', 'the no-op returns the existing item and never overwrites its payload');
  const ats = await enqueueIntakeItem(db, { ...mail('msg-1'), sourceKind: 'ats', collector: 'scan@1' }, T0);
  check(ats.created && ats.item.intakeId !== first.item.intakeId, 'the same origin_ref under another source_kind is a different item');
  check(first.item.status === 'pending' && first.item.attempts === 0 && first.item.payloadHash.length === 64, 'a new item is pending, attempts 0, payload hash computed');
  check(await rejects(() => enqueueIntakeItem(db, { sourceKind: 'ats', originRef: 'r', collector: 'c', contentType: 't' })), 'an item with neither a payload hash nor an inline payload is rejected');

  // ── atomic batch hand-over ─────────────────────────────────────────────────
  const before = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM intake_items'))[0].n);
  const bad = await rejects(() => enqueueIntakeItems(db, [mail('b-1'), mail('b-2'), mail('b-3', { sourceKind: 'bogus' as never })]));
  const afterBad = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM intake_items'))[0].n);
  check(bad && afterBad === before, 'a batch with one invalid item commits nothing (all-or-nothing hand-over)');
  const ok = await enqueueIntakeItems(db, [mail('b-1'), mail('b-2'), mail('msg-1')], T0);
  check(ok.map((r) => r.created).join() === 'true,true,false', 'a valid batch commits new items and reports the existing one as not created');

  // ── claim, lease, complete ─────────────────────────────────────────────────
  const claimA = await claimIntakeItems(db, { owner: 'w1', limit: 2, leaseMs: 60_000, now: at(10_000) });
  check(claimA.length === 2 && claimA.every((i) => i.status === 'running' && i.attempts === 1 && i.leaseOwner === 'w1'), 'claim moves items to running with attempts+1 and the lease owner');
  check(claimA[0].collectedAt <= claimA[1].collectedAt && claimA[0].leaseExpiresAt === at(70_000).toISOString(), 'claim is ordered by collection time and sets the lease expiry');
  const claimB = await claimIntakeItems(db, { owner: 'w2', limit: 100, leaseMs: 60_000, now: at(10_000) });
  check(!claimB.some((i) => claimA.some((a) => a.intakeId === i.intakeId)), 'an item held under a live lease is not claimed again');

  const mine = claimA[0].intakeId;
  check(await completeIntakeItem(db, mine, 'intruder', { status: 'success' }, at(20_000)) === null, 'completion by a worker that does not hold the lease changes nothing');
  check((await getIntakeItem(db, mine))?.status === 'running', 'the item is still running after the rejected completion');
  const done = await completeIntakeItem(db, mine, 'w1', { status: 'success', extractionStatus: 'unrecognized' }, at(20_000));
  const doneItem = await getIntakeItem(db, mine);
  check(done === 'success' && doneItem?.extractionStatus === 'unrecognized' && doneItem.leaseOwner === null, 'success with extraction_status unrecognized is final and clears the lease (not retried forever)');
  check(await completeIntakeItem(db, mine, 'w1', { status: 'failed', error: { class: 'x', retryable: false, message: 'm', stage: 's' } }) === null, 'a finished item cannot be completed again');

  const partialId = claimA[1].intakeId;
  const partialErr = { class: 'bad_opportunity', retryable: false, message: 'one link unreadable', stage: 'opportunity-extraction' };
  await completeIntakeItem(db, partialId, 'w1', { status: 'partial', extractionStatus: 'partial', error: partialErr }, at(21_000));
  check((await getIntakeItem(db, partialId))?.lastError?.class === 'bad_opportunity', 'partial keeps the structured reason on the row');

  // ── claim by source kind (Story #191: the email bridge must not take ATS items) ─
  {
    const kindDb = await freshDb('kind.db');
    await enqueueIntakeItem(kindDb, mail('kind-email'), T0);
    await enqueueIntakeItem(kindDb, { ...mail('kind-ats'), sourceKind: 'ats' }, T0);
    const onlyEmail = await claimIntakeItems(kindDb, { owner: 'e', limit: 10, leaseMs: 60_000, sourceKind: 'email', now: at(1_000) });
    check(onlyEmail.length === 1 && onlyEmail[0].originRef === 'kind-email', 'claim with sourceKind takes only items of that collector kind');
    const rest = await claimIntakeItems(kindDb, { owner: 'any', limit: 10, leaseMs: 60_000, now: at(2_000) });
    check(rest.length === 1 && rest[0].originRef === 'kind-ats', 'claim without sourceKind still takes whatever is pending');
    await kindDb.close();
  }

  // ── retry, backoff, exhaustion ─────────────────────────────────────────────
  const rq = await enqueueIntakeItem(db, mail('retry-me'), at(30_000));
  const c1 = await claimIntakeItems(db, { owner: 'w3', limit: 50, leaseMs: 60_000, now: at(30_000) });
  const target = c1.find((i) => i.intakeId === rq.item.intakeId)!;
  const transient = { class: 'lock', retryable: true, message: 'database is locked', stage: 'opportunity-extraction' };
  const st = await completeIntakeItem(db, target.intakeId, 'w3', { status: 'retry', error: transient }, at(31_000));
  const retrying = await getIntakeItem(db, target.intakeId);
  check(st === 'retry' && retrying?.nextAttemptAt === at(31_000 + retryDelayMs(1)).toISOString(), 'retry schedules the next attempt with backoff');
  check((await claimIntakeItems(db, { owner: 'w3', limit: 50, leaseMs: 1000, now: at(31_000) })).length === 0, 'a retry is not claimable before its time');
  const due = await claimIntakeItems(db, { owner: 'w3', limit: 50, leaseMs: 1000, now: at(31_000 + retryDelayMs(1)) });
  const dueTarget = due.find((i) => i.intakeId === target.intakeId);
  check(dueTarget?.attempts === 2 && dueTarget.status === 'running', 'a due retry is claimed again with attempts+1');
  const exhausted = await completeIntakeItem(db, target.intakeId, 'w3', { status: 'retry', error: transient, maxAttempts: 2 }, at(900_000));
  check(exhausted === 'failed' && (await getIntakeItem(db, target.intakeId))?.lastError?.class === 'lock', 'a retry whose attempts are spent becomes failed and keeps the reason');
  check(retryDelayMs(1) === 60_000 && retryDelayMs(3) === 240_000 && retryDelayMs(30) === 3_600_000, 'backoff doubles from 1 minute and is capped at 1 hour');

  // ── crash recovery by lease expiry ─────────────────────────────────────────
  const cr = await enqueueIntakeItem(db, mail('crash-me'), at(1_000_000));
  const k1 = await claimIntakeItems(db, { owner: 'dead', limit: 100, leaseMs: 5_000, now: at(1_000_000) });
  check(k1.some((i) => i.intakeId === cr.item.intakeId), 'the soon-to-crash worker holds the item');
  const k2 = await claimIntakeItems(db, { owner: 'alive', limit: 100, leaseMs: 5_000, now: at(1_006_000) });
  const recovered = k2.find((i) => i.intakeId === cr.item.intakeId);
  check(recovered?.leaseOwner === 'alive' && recovered.attempts === 2, 'after the lease expires another worker recovers and reclaims the item (attempts 2)');
  check(await completeIntakeItem(db, cr.item.intakeId, 'dead', { status: 'success' }, at(1_007_000)) === null, 'the stale worker that lost the lease cannot overwrite the new owner');
  // poison item: every claim "crashes" until attempts reach the cap, then it is failed, never an endless loop
  const po = await enqueueIntakeItem(db, mail('poison'), at(2_000_000));
  let t = 2_000_000;
  for (let i = 0; i < DEFAULT_MAX_ATTEMPTS; i++) { await claimIntakeItems(db, { owner: `p${i}`, limit: 1000, leaseMs: 1000, now: at(t) }); t += 2000; }
  await claimIntakeItems(db, { owner: 'final', limit: 1000, leaseMs: 1000, now: at(t) });
  const poison = await getIntakeItem(db, po.item.intakeId);
  check(poison?.status === 'failed' && poison.lastError?.class === 'lease_expired' && poison.attempts === DEFAULT_MAX_ATTEMPTS, 'a poison item is failed (lease_expired) once its attempts are spent');

  // ── composition: completion inside the caller's transaction ────────────────
  const cx = await enqueueIntakeItem(db, mail('compose'), at(3_000_000));
  await claimIntakeItems(db, { owner: 'wc', limit: 1000, leaseMs: 60_000, now: at(3_000_000) });
  await db.exec('CREATE TABLE IF NOT EXISTS _probe (v TEXT)');
  const threw = await rejects(() => db.transaction(async (tx) => {
    await tx.exec("INSERT INTO _probe (v) VALUES ('opportunity')");
    await completeIntakeItem(tx, cx.item.intakeId, 'wc', { status: 'success' }, at(3_001_000));
    throw new Error('crash before commit');
  }));
  const probe = Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM _probe'))[0].n);
  check(threw && probe === 0 && (await getIntakeItem(db, cx.item.intakeId))?.status === 'running', 'a crash inside the caller transaction rolls back the new status together with its other writes');
  await db.transaction(async (tx) => {
    await tx.exec("INSERT INTO _probe (v) VALUES ('opportunity')");
    await completeIntakeItem(tx, cx.item.intakeId, 'wc', { status: 'success' }, at(3_002_000));
  });
  check(Number((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM _probe'))[0].n) === 1 && (await getIntakeItem(db, cx.item.intakeId))?.status === 'success', 'the same writes commit together when the transaction succeeds');

  const counts = await countIntakeItemsByStatus(db);
  check(Object.keys(counts).every((s) => ['pending', 'running', 'success', 'partial', 'failed', 'retry'].includes(s)), 'every stored status belongs to the registry vocabulary');
  check((await getIntakeItemByKey(db, 'email', 'msg-1'))?.originRef === 'msg-1', 'lookup by (source_kind, origin_ref) works');
  await db.close();

  // Cross-worker concurrency belongs to the canonical PostgreSQL integration gate after cutover.
  // This suite keeps the backend-independent queue contract on isolated PostgreSQL schemas.
} finally {
  releaseSandbox(sandbox);
}
