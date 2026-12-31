// A worker serves its own class first and then helps the queues of CLASS_SERVICE_ORDER, so configured workers never idle behind a
// backlog; maintenance consumes its owning Discovery/Retry class and never becomes a fifth pool.
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs'; import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts'; import { setOnboardingState } from './support/lane-state-fixture.ts';
import { runPoolPass } from '../src/onboarding-pool.ts'; import { readWorkerCapacitySnapshot } from '../src/onboarding-worker-capacity.ts';
import { setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';
const check=(ok:boolean,w:string)=>ok?pass(w):fail(w); const dir=mkdtempSync(join(tmpdir(),'scope-class-cap-')); const T0='2026-10-14T12:00:00.000Z';
const snap={contentType:'text/plain',sourceMethod:'ats-api',payload:null,captureStatus:'success' as const};
try {
  const db=new DbDriver(join(dir,'c.db'));
  await setOnboardingWorkerMaxima(db,{execution:2,discovery:1,heavy:1,retry:1},T0);
  await setOnboardingState(db,{provider:'greenhouse-api'},'onboarded',{reason:'test'});
  for(let n=1;n<=10;n++){const id=(await enrichPosting(db,{origin:'ats',url:`https://boards.greenhouse.io/job/${n}`,provider:'x',company:'Acme',title:`R${n}`,snapshot:snap})).postingId!;await db.query("UPDATE retrieval_retries SET next_retry_at='2026-10-14T00:00:00.000Z',provider='boards.greenhouse.io',attempt_count=0 WHERE posting_id=?",[id]);}
  for(let n=1;n<=4;n++){const h=`disc${n}.example.org`;const id=(await enrichPosting(db,{origin:'ats',url:`https://${h}/job/1`,provider:'x',company:'Acme',title:`D${n}`,snapshot:snap})).postingId!;await db.query("UPDATE retrieval_retries SET next_retry_at='2026-10-14T00:00:00.000Z',provider=? WHERE posting_id=?",[h,id]);}
  let ex=0,exPeak=0,di=0,diPeak=0; const maint:string[]=[];
  await runPoolPass({db,now:()=>new Date(T0),log:()=>undefined,execute:async(r:{runId:number;postingIds:number[]})=>{if(r.runId>0){di++;diPeak=Math.max(diPeak,di);await new Promise(x=>setTimeout(x,20));di--;return;}ex++;exPeak=Math.max(exPeak,ex);await new Promise(x=>setTimeout(x,20));await db.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(()=>'?').join(',')})`,r.postingIds);ex--;}} as never,{workerPrefix:'wc',maintenance:{'maintenance:strategy-health':async()=>{maint.push('strategy-health');return {ok:true};}}});
  check(exPeak>=2,'Execution backlog uses at least its own two workers');
  check(diPeak<=2,'browser-bound Discovery is served only by the Discovery and Heavy workers');
  check(maint.length===1,'Discovery-owned maintenance runs without a fifth worker class');
  const cap=await readWorkerCapacitySnapshot(db,T0);
  check(Object.keys(cap.classes).sort().join(',')==='discovery,execution,heavy,retry','capacity model contains exactly four worker classes');
  check(Object.values(cap.classes).every(c=>c.active===0&&c.dispatching===0),'all claims/dispatch phases are released after the pass');
  await db.close();
} finally { rmSync(dir,{recursive:true,force:true}); }
