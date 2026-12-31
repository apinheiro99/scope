// ONE executable-now truth after lane-wide timing retirement.
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs'; import { DbDriver } from '../src/db/driver.ts'; import { enrichPosting } from '../src/posting-enrichment.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts'; import { ensureLane, baseLaneStrategy, promoteWithStrategy, recordStrategyAttemptFailed } from '../src/lane-strategy-catalog.ts';
import { QUEUE_KINDS, readLaneQueueCounts, readQueue } from '../src/onboarding-queues.ts'; import { onboardingScopeOf } from '../src/onboarding-eligibility-store.ts'; import { pendingByLane, readReadiness } from '../src/onboarding-readiness.ts'; import { readLaneCatalog } from '../src/lane-catalog-read.ts';
const check=(ok:boolean,what:string)=>ok?pass(what):fail(what); const dir=mkdtempSync(join(tmpdir(),'scope-readiness-parity-'));
const snap={contentType:'text/plain',sourceMethod:'ats-api',payload:null,captureStatus:'success' as const}; const NOW='2026-10-14T12:00:00.000Z',PAST='2026-10-14T01:00:00.000Z',FUTURE='2026-10-14T18:00:00.000Z',PROVIDER_BASELINE='2026-10-14T12:00:15.000Z';
try{
 const db=new DbDriver(join(dir,'p.db')); let n=0;
 const post=async(host:string,nextRetryAt=PAST)=>{const id=(await enrichPosting(db,{origin:'ats',url:`https://${host}/job/${++n}`,provider:'x',company:'Acme',title:`Role ${n}`,snapshot:snap})).postingId!; await db.query('UPDATE retrieval_retries SET next_retry_at=?,provider=?,attempt_count=1,first_attempt_at=? WHERE posting_id=?',[nextRetryAt,host,PAST,id]); return id;};
 const lanes={free:'boards.greenhouse.io',denied:'jobs.denied.example.org',notdue:'jobs.notdue.example.org',nostrategy:'jobs.nostrategy.example.org'};
 await setOnboardingState(db,{provider:'greenhouse-api'},'onboarded',{reason:'test'});
 const ids:Record<string,number>={}; for(const [k,h] of Object.entries(lanes)) ids[k]=await post(h,k==='notdue'?FUTURE:PAST); await db.query('UPDATE postings SET onboarding_hold=NULL');
 for (const kind of QUEUE_KINDS) await readQueue(db,kind,NOW);
 const allQueues=async()=> (await Promise.all(QUEUE_KINDS.map((kind)=>readQueue(db,kind,NOW)))).flatMap((p)=>p.rows);
 const laneKey=async(id:number)=>{const row=(await allQueues()).find(r=>r.postingId===id); if(!row) throw new Error(`posting ${id} not routed`); return row.identity.lane;};
 const L:Record<string,string>={}; for(const k of Object.keys(lanes)) L[k]=await laneKey(ids[k]);
 await ensureLane(db,L.nostrategy,NOW); await db.query("INSERT INTO lane_discovery_runs(provider,status,phase,rung_index,ladder,created_at,updated_at,stop_reason,finished_at) VALUES(?,'stopped','ladder',0,'[]',?,?, 'no_reusable_strategy',?)",[L.nostrategy,PAST,PAST,PAST]);
 const runId=Number((await db.query<{id:number}>('SELECT MAX(id) AS id FROM lane_discovery_runs'))[0].id); await recordStrategyAttemptFailed(db,L.nostrategy,{...(await baseLaneStrategy(db,L.nostrategy)),reason:'no_reusable_strategy',runId},PAST);
 await db.query("INSERT INTO runtime_settings(key,value,updated_at) VALUES('onboarding_lane_denylist',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[L.denied,NOW]);
 const sched=await readReadiness(db,NOW), pending=await pendingByLane(db,NOW); const queues=await allQueues(); const catalog=await readLaneCatalog(db,NOW);
 const qr=(lane:string)=>queues.filter(r=>r.identity.lane===lane&&r.runnable).length; const cr=(lane:string)=>catalog.rows.find(r=>r.lane===lane)?.queue.ready??0;
 check(sched.eligible.has(L.free)&&pending.get(L.free)?.runnable===1&&qr(L.free)===1&&cr(L.free)===1,'due control lane is Ready on scheduler, canonical queues and catalog');
 check(!sched.eligible.has(L.denied)&&(pending.get(L.denied)?.runnable??0)===0&&qr(L.denied)===0&&cr(L.denied)===0,'denylisted lane is non-runnable everywhere');
 check((pending.get(L.notdue)?.runnable??0)===0&&qr(L.notdue)===0&&cr(L.notdue)===0,'future next_retry_at is non-runnable everywhere');
 check(catalog.rows.find(r=>r.lane===L.nostrategy)?.unresolved?.attempts===1&&(pending.get(L.nostrategy)?.runnable??0)===1&&qr(L.nostrategy)===1,'strategy exhaustion remains visible as history but due recoverable work stays runnable');
 const heavy=await post('jobs.heavy.example.org',PAST); await db.query('UPDATE retrieval_retries SET retry_exhausted=TRUE WHERE posting_id=?',[heavy]); const heavyQueue=await readQueue(db,'heavy',NOW,{limit:200}); const heavyRow=heavyQueue.rows.find(r=>r.postingId===heavy); check(heavyRow?.runnable===true&&heavyRow.strategy===null,'retry-exhausted due work is Heavy-ready without requiring a Strategy'); const heavyLane=heavyRow!.identity.lane; await db.query('UPDATE retrieval_retries SET next_retry_at=? WHERE posting_id=?',[FUTURE,heavy]); const heavyFuture=(await readLaneQueueCounts(db,NOW)).get(heavyLane); check((heavyFuture?.coolingDown??0)>=1&&(heavyFuture?.blocked??0)===0,'future Heavy work without a Strategy is Cooling down, never Blocked');

 // A future ordinary posting in a persisted Discovery checkpoint must not become a lane-wide gate.
 const sib=await post('jobs.rotate.example.org',PAST); const waiting=await post('jobs.rotate.example.org',FUTURE);
 const rotateLane=await laneKey(sib); await ensureLane(db,rotateLane,NOW);
 await db.query("INSERT INTO lane_discovery_runs(provider,status,phase,rung_index,ladder,created_at,updated_at) VALUES(?,'running','ladder',0,'[1]',?,?)",[rotateLane,NOW,NOW]);
 const rotateRun=Number((await db.query<{id:number}>('SELECT MAX(id) AS id FROM lane_discovery_runs'))[0].id);
 await db.query("INSERT INTO lane_discovery_run_steps(run_id,seq,phase,rung_size,posting_ids,status,planned_at) VALUES(?,1,'ladder',1,?,'planned',?)",[rotateRun,JSON.stringify([waiting]),NOW]);
 const rotateReadiness=await readReadiness(db,NOW);
 check(rotateReadiness.eligible.has(rotateLane),'an ordinary future checkpoint does not block a due sibling in the same Discovery lane');
 await db.query("UPDATE retrieval_retries SET status='throttled', failure_class='rate_limited', reason='http_429', http_status=429, last_attempt_at=?, retry_after_seconds=NULL WHERE posting_id=?",[NOW,waiting]);
 const throttledReadiness=await readReadiness(db,NOW);
 check(!throttledReadiness.eligible.has(rotateLane),'an explicit future 429 checkpoint pauses the provider lane until Retry-After opens');
 check(throttledReadiness.waits.get(rotateLane)?.reason==='provider_rate_limit'&&throttledReadiness.waits.get(rotateLane)?.until===PROVIDER_BASELINE,'without Retry-After, provider hold uses the 15s baseline instead of the posting exponential backoff');
 const rotateQueue=await readQueue(db,'retry',NOW,{limit:200});
 const dueSibling=rotateQueue.rows.find(r=>r.postingId===sib)!;
 check(!dueSibling.runnable&&dueSibling.waitReason==='Provider rate limit'&&dueSibling.nextEligibleAt===PROVIDER_BASELINE,'Discovery siblings are projected into Delayed Retry while the provider hold is fresh');

 // The same fresh 429 hold is provider-scoped across lifecycle/classes: Active Execution siblings must not bypass it.
 const activeDue=await post('acme.wd5.myworkdayjobs.com',PAST); const active429=await post('acme.wd5.myworkdayjobs.com',FUTURE);
 const activeLane=await laneKey(activeDue); await ensureLane(db,activeLane,NOW); await promoteWithStrategy(db,activeLane,{reason:'test_builtin'});
 await db.query("UPDATE retrieval_retries SET attempt_count=0,status='pending' WHERE posting_id=?",[activeDue]);
 await db.query("UPDATE retrieval_retries SET status='throttled', failure_class='rate_limited', reason='http_429', http_status=429, last_attempt_at=?, retry_after_seconds=120 WHERE posting_id=?",[NOW,active429]);
 const activeReadiness=await readReadiness(db,NOW);
 check(!activeReadiness.eligible.has(activeLane)&&activeReadiness.gates.get(activeLane)==='provider_rate_limit'&&activeReadiness.waits.get(activeLane)?.until==='2026-10-14T12:02:00.000Z','explicit Retry-After owns the shared provider hold instead of the posting retry clock');
 const activeRetry=await readQueue(db,'retry',NOW,{limit:200}); const activeSibling=activeRetry.rows.find(r=>r.postingId===activeDue)!;
 check(!activeSibling.runnable&&activeSibling.waitReason==='Provider rate limit'&&activeSibling.nextEligibleAt==='2026-10-14T12:02:00.000Z','Execution sibling is projected into Delayed Retry for the exact Retry-After provider hold');

 // Holds that Discovery candidate registration deliberately rejects must not create ghost Ready lanes.
 const ghost=await post('jobs.ghost.example.org',PAST); await db.query('DELETE FROM retrieval_retries WHERE posting_id=?',[ghost]); await db.query("UPDATE postings SET onboarding_hold='company_noncanonical' WHERE id=?",[ghost]);
 const ghostLane=onboardingScopeOf('https://jobs.ghost.example.org/job/1').provider;
 const ghostReadiness=await readReadiness(db,NOW);
 check(!ghostReadiness.eligible.has(ghostLane),'an inadmissible held posting cannot make a ghost Discovery lane Ready');
 const byLane=new Map<string,number>(); for(const r of queues) if(r.runnable) byLane.set(r.identity.lane,(byLane.get(r.identity.lane)??0)+1); for(const [lane,v] of pending) check((byLane.get(lane)??0)===v.runnable,`lane ${lane}: queue and pool runnable counts agree`); check([...byLane.keys()].every(l=>sched.eligible.has(l)),'every runnable queue lane is scheduler-Ready');
 const cols=new Set((await db.query<{c:string}>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='lane_strategy_runtime'")).map(r=>r.c)); check(!cols.has('next_slot_at')&&!cols.has('next_eligible_at'),'parity uses no lane-wide timing state');
 await db.query("UPDATE runtime_settings SET value=? WHERE key='onboarding_lane_denylist'",[`${L.denied},${L.free}`]); const blockedCounts=await readLaneQueueCounts(db,NOW); const blockedFree=blockedCounts.get(L.free); check((blockedFree?.blocked??0)>=1&&(blockedFree?.coolingDown??0)===0,'denylisted non-Discovery work is counted Blocked, never Cooling down, in the Lane Catalog counters');
 await db.close();
}finally{rmSync(dir,{recursive:true,force:true});}
