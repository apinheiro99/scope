// Posting-owned lease contract after the onboarding throughput redesign.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { getRetry, recordAttempt, registerRetry, resolveRetry } from '../src/retrieval-retry-store.ts';
import { claimPostingLease, claimProviderLease, holdsLease, liveLeaseCount, releaseLease, renewLease } from '../src/execution-lease.ts';
import { readProviderRetryCapacity } from '../src/provider-retry-capacity.ts';

const check = (ok: boolean, what: string) => ok ? pass(what) : fail(what);
const dir = mkdtempSync(join(tmpdir(), 'scope-exec-lease-'));
const T0 = '2026-10-15T12:00:00.000Z';
const at = (s: number) => new Date(Date.parse(T0) + s * 1000).toISOString();
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
try {
  const file = join(dir, 'l.db');
  const db = new DbDriver(file), other = new DbDriver(file);
  const add = async (host: string, n: number) => {
    const id = (await enrichPosting(db,{origin:'ats',url:`https://${host}/jobs/${n}`,provider:'x',company:'Acme',title:`E ${n}`,snapshot:snap})).postingId!;
    await resolveRetry(db,id); await registerRetry(db,{postingId:id,provider:host,failureClass:'not_fetched',now:at(-3600)}); return id;
  };

  const leaseCols = new Set((await db.query<{name:string}>("SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='retrieval_retries'")).map(r=>r.name));
  const runtimeCols = new Set((await db.query<{name:string}>("SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='lane_strategy_runtime'")).map(r=>r.name));
  check(leaseCols.has('lease_owner') && leaseCols.has('lease_expires_at'), 'work items persist the posting lease');
  check(!runtimeCols.has('next_slot_at') && !runtimeCols.has('next_eligible_at') && !runtimeCols.has('interval_seconds'), 'Catalog runtime has no lane timing columns');

  console.log('\nposting uniqueness');
  const a=await add('post.example.org',1), b=await add('post.example.org',2);
  const a1=await claimPostingLease(db,{postingId:a,owner:'A',now:T0,ttlSeconds:60});
  const a2=await claimPostingLease(other,{postingId:a,owner:'B',now:T0,ttlSeconds:60});
  const b1=await claimPostingLease(other,{postingId:b,owner:'B',now:T0,ttlSeconds:60});
  check(a1.claimed && !a2.claimed && a2.reason==='leased' && b1.claimed, 'same posting is exclusive while independent postings can run concurrently');

  console.log('\nshared provider capacity');
  for (const id of [a,b]) { await releaseLease(db,id,'A'); await releaseLease(db,id,'B'); }
  await readProviderRetryCapacity(db,'post.example.org',6,T0);
  const [r1,r2]=await Promise.all([
    claimProviderLease(db,{postingId:a,provider:'post.example.org',owner:'A',now:T0,concurrency:1}),
    claimProviderLease(other,{postingId:b,provider:'post.example.org',owner:'B',now:T0,concurrency:1}),
  ]);
  check([r1,r2].filter(r=>r.claimed).length===1 && [r1,r2].filter(r=>!r.claimed).every(r=>!r.claimed&&r.reason==='provider_concurrency'), 'one shared provider-capacity claim gates fast-path and Retry workers alike');
  check(await liveLeaseCount(db,'post.example.org',T0)===1, 'provider concurrency is measured from persisted live posting leases');

  console.log('\nexpired takeover and stale fencing');
  for (const id of [a,b]) { await releaseLease(db,id,'A'); await releaseLease(db,id,'B'); }
  const t=await add('take.example.org',1);
  check((await claimPostingLease(db,{postingId:t,owner:'A',now:T0,ttlSeconds:60})).claimed, 'A leases the posting');
  check(!(await claimPostingLease(other,{postingId:t,owner:'B',now:at(30),ttlSeconds:60})).claimed, 'live lease cannot be taken');
  check(await renewLease(db,t,'A',at(30),60), 'heartbeat renews posting lease');
  check((await claimPostingLease(other,{postingId:t,owner:'B',now:at(200),ttlSeconds:60})).claimed, 'expired lease can be taken over');
  check(!(await holdsLease(db,t,'A',at(200))) && !(await renewLease(db,t,'A',at(200))), 'stale owner is fenced out');
  check(!(await recordAttempt(db,t,{status:'unverifiable',failureClass:'unverifiable',now:at(201),leaseOwner:'A'})), 'stale owner cannot settle');
  check(await recordAttempt(db,t,{status:'unverifiable',failureClass:'unverifiable',now:at(202),leaseOwner:'B'}), 'current owner can settle exactly once');

  await other.close(); await db.close();
} finally { rmSync(dir,{recursive:true,force:true}); }
