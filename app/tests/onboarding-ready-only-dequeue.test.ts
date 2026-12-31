// Posting timing remains posting-owned after worker specialization: future work never consumes a worker;
// class saturation is isolated and queue/backlog truth stays in onboarding-queues.ts.
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { pass,fail,rmSync } from './helpers.mjs'; import { DbDriver } from '../src/db/driver.ts'; import { enrichPosting } from '../src/posting-enrichment.ts';
import { activateLaneRecipe,laneSpec } from './support/lane-recipe-fixture.ts'; import { setOnboardingState } from './support/lane-state-fixture.ts';
import { runPoolPass } from '../src/onboarding-pool.ts'; import { readQueue } from '../src/onboarding-queues.ts'; import { setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';
const check=(ok:boolean,w:string)=>ok?pass(w):fail(w);const dir=mkdtempSync(join(tmpdir(),'scope-ready-specialized-'));const T0='2026-10-14T12:00:00.000Z';const at=(s:number)=>new Date(Date.parse(T0)+s*1000).toISOString();
const snap={contentType:'text/plain',sourceMethod:'ats-api',payload:null,captureStatus:'success' as const};
try {
 const db=new DbDriver(join(dir,'r.db')); await setOnboardingWorkerMaxima(db,{execution:1,discovery:1,heavy:1,retry:1},T0);
 await setOnboardingState(db,{provider:'exec.example.org'},'onboarded',{reason:'test'});await activateLaneRecipe(db,laneSpec('exec.example.org'),T0);
 const add=async(host:string,due:string)=>{const id=(await enrichPosting(db,{origin:'ats',url:`https://${host}/j/1`,provider:'x',company:'Acme',title:'R',snapshot:snap})).postingId!;await db.query('UPDATE retrieval_retries SET next_retry_at=?,provider=? WHERE posting_id=?',[due,host,id]);return id;};
 const ex=await add('exec.example.org',at(-10)); const future=await add('disc.example.org',at(60));
 const ran:number[]=[]; let clock=Date.parse(T0);
 const deps={db,now:()=>new Date(clock),log:()=>undefined,execute:async(r:{postingIds:number[]})=>{ran.push(...r.postingIds);if(r.postingIds.length)await db.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(()=>'?').join(',')})`,r.postingIds);}} as never;
 await runPoolPass(deps,{workerPrefix:'a'});
 check(ran.includes(ex)&&!ran.includes(future),'future Discovery posting consumes no worker before next_retry_at');
 check((await readQueue(db,'retry',T0)).rows.some(r=>r.postingId===future&&!r.runnable),'future posting remains visible exclusively in Delayed Retry until its own next-at opens');
 clock=Date.parse(at(61));await runPoolPass(deps,{workerPrefix:'b'});check(ran.includes(future),'posting runs on the first pass after its own due time opens');

 const cols=new Set((await db.query<{c:string}>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='lane_strategy_runtime'")).map(r=>r.c));
 check(!cols.has('next_slot_at')&&!cols.has('next_eligible_at'),'no retired lane timing shadow returned');
 await db.close();
} finally {rmSync(dir,{recursive:true,force:true});}
