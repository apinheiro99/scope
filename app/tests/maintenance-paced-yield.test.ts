// Maintenance timing is posting-owned: a mid-ladder yield persists only that item's resume + next-at.
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs'; import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts'; import { recordLivenessEvent } from '../src/liveness-store.ts';
import { registerRetry } from '../src/retrieval-retry-store.ts'; import { runRevalidationCycle } from '../src/liveness-revalidation.ts'; import { runExpiredRecheckCycle } from '../src/expired-recheck.ts';
import type { LadderOutcome, LadderRequest } from '../src/retrieval-ladder.ts';
const check=(ok:boolean,what:string)=>ok?pass(what):fail(what);
const dir=mkdtempSync(join(tmpdir(),'scope-maint-posting-time-')); const T0=Date.parse('2026-10-20T12:00:00.000Z'); let clock=T0;
const snap={contentType:'text/plain',sourceMethod:'ats-api',payload:null,captureStatus:'success' as const}; const iso=(n:number)=>new Date(n).toISOString();
const live={outcome:'verified',reason:'title_match',accepted:true,stage:'http',retrievalUrl:'',attempts:[]} as LadderOutcome;
const expired={outcome:'listing_or_expired',reason:'expired_text',accepted:false,stage:'http',retrievalUrl:'',attempts:[]} as LadderOutcome;
const paced=(untilMs:number):LadderOutcome=>({outcome:'unavailable',accepted:false,stage:null,reason:'paced_wait',retrievalUrl:'',attempts:[{stage:'provider',ran:true,outcome:'unverifiable',reason:'x'}],paced:{untilMs,resume:{stage:'http',attempts:[{stage:'provider',ran:true,outcome:'unverifiable',reason:'x'}],best:null}}} as LadderOutcome);
try {
 const db=new DbDriver(join(dir,'m.db'));
 await db.exec("UPDATE runtime_settings SET value='0' WHERE key='provider_onboarding_gate_enabled'");
 const post=async(n:number,host:string)=>(await enrichPosting(db,{origin:'ats',url:`https://${host}/jobs/${n}`,provider:'x',company:'Acme',title:`Role ${n}`,snapshot:snap})).postingId!;
 const verified=async(n:number,host:string)=>{const id=await post(n,host); await db.exec('UPDATE postings SET onboarding_hold=NULL WHERE id=?',[id]); await recordLivenessEvent(db,{postingId:id,result:'active',code:'retrieval_verified',reason:'title_match'}); await db.exec('UPDATE job_liveness SET checked_at=? WHERE posting_id=?',[iso(T0-80*3600000),id]); await db.exec('DELETE FROM retrieval_retries WHERE posting_id=?',[id]); return id;};
 const expiredRow=async(n:number,host:string)=>{const id=await post(n,host); await registerRetry(db,{postingId:id,provider:host,failureClass:'not_fetched',now:iso(T0-48*3600000)}); await db.exec("UPDATE retrieval_retries SET status='expired',next_retry_at=NULL,reason='expired_text',http_status=200,attempt_count=1,recheck_count=1,failure_class='listing_or_expired',updated_at=? WHERE posting_id=?",[iso(T0-48*3600000),id]); await db.exec("UPDATE postings SET queue_state='expired' WHERE id=?",[id]); return id;};
 const base={db,now:()=>new Date(clock),log:()=>{}};

 console.log('\nrevalidation item owns its yield');
 const r=await verified(1,'r.example.org'); clock=T0+10*3600000; const until=clock+90000;
 const y=await runRevalidationCycle({...base,retrieve:async()=>paced(until)});
 const row=(await db.query<{resume:string|null;next_liveness_check:string;lease_owner:string|null;check_count:number}>('SELECT resume,next_liveness_check,lease_owner,check_count FROM posting_revalidation WHERE posting_id=?',[r]))[0];
 check(y.attempted===0&&row.check_count===0&&row.resume!==null&&JSON.parse(row.resume).stage==='http'&&Date.parse(row.next_liveness_check)===until&&row.lease_owner===null,'yield persists only posting resume/next_liveness_check and releases lease');
 const runtimeCols=new Set((await db.query<{c:string}>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='lane_strategy_runtime'")).map(x=>x.c));
 check(!runtimeCols.has('next_slot_at')&&!runtimeCols.has('next_eligible_at'),'maintenance creates no lane timing state');
 clock=until+1; let resumed:LadderRequest['resume']|undefined; await runRevalidationCycle({...base,retrieve:async(req)=>{resumed=req.resume; return live;}});
 check(resumed?.stage==='http','revalidation resumes at the persisted stage when its posting is due');

 console.log('\nexpired recheck owns the same contract');
 const e=await expiredRow(2,'e.example.org'); clock=T0+30*3600000; const eUntil=clock+60000;
 await runExpiredRecheckCycle({...base,retrieve:async()=>paced(eUntil)});
 const er=(await db.query<{recheck_resume:string|null;recheck_next_at:string;lease_owner:string|null;recheck_count:number}>('SELECT recheck_resume,recheck_next_at,lease_owner,recheck_count FROM retrieval_retries WHERE posting_id=?',[e]))[0];
 check(er.recheck_resume!==null&&JSON.parse(er.recheck_resume).stage==='http'&&Date.parse(er.recheck_next_at)===eUntil&&er.lease_owner===null&&er.recheck_count===1,'Expired yield persists only recheck resume/next-at and leaves certainty count untouched');
 clock=eUntil+1; let eResume:LadderRequest['resume']|undefined; await runExpiredRecheckCycle({...base,retrieve:async(req)=>{eResume=req.resume; return expired;}});
 const done=(await db.query<{recheck_resume:string|null;recheck_count:number}>('SELECT recheck_resume,recheck_count FROM retrieval_retries WHERE posting_id=?',[e]))[0];
 check(eResume?.stage==='http'&&done.recheck_resume===null&&done.recheck_count===2,'Expired recheck resumes and counts exactly one real read');
 await db.close();
} finally { rmSync(dir,{recursive:true,force:true}); }
