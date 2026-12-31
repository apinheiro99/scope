// Adversarial checks for the posting-owned lease/fence model.
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts'; import { enrichPosting } from '../src/posting-enrichment.ts';
import { claimPostingLease, releaseLease } from '../src/execution-lease.ts';
import { getRetry, registerRetry, resolveRetry } from '../src/retrieval-retry-store.ts';
import { runRetryCycle } from '../src/retrieval-retry-worker.ts'; import type { LadderOutcome } from '../src/retrieval-ladder.ts';
const check=(ok:boolean,what:string)=>ok?pass(what):fail(what);
const dir=mkdtempSync(join(tmpdir(),'scope-lease-audit-')); const T='2026-10-15T12:00:00.000Z';
const snap={contentType:'text/plain',sourceMethod:'ats-api',payload:null,captureStatus:'success' as const};
try {
 const db=new DbDriver(join(dir,'a.db'));
 const add=async(n:number)=>{const id=(await enrichPosting(db,{origin:'ats',url:`https://a.example.org/jobs/${n}`,provider:'x',company:'Acme',title:`R${n}`,snapshot:snap})).postingId!; await resolveRetry(db,id); await registerRetry(db,{postingId:id,provider:'a.example.org',failureClass:'not_fetched',now:T}); return id;};
 console.log('\ntransaction atomicity');
 const a=await add(1); let rolled=false;
 try { await db.transaction(async(tx)=>{check((await claimPostingLease(tx,{postingId:a,owner:'A',now:T})).claimed,'posting lease can join caller transaction'); throw new Error('rollback');}); } catch { rolled=true; }
 const owner=(await db.query<{o:string|null}>('SELECT lease_owner AS o FROM retrieval_retries WHERE posting_id=?',[a]))[0].o;
 check(rolled&&owner===null,'rollback removes the lease with the caller transaction');

 console.log('\nstale worker has zero effects');
 const b=await add(2); const before=(await getRetry(db,b))!.attemptCount;
 let stolen=false;
 const verified: LadderOutcome={outcome:'verified',accepted:true,stage:'http',reason:'title_match',retrievalUrl:'u',attempts:[],page:{structured:true,titles:['R2'],company:'Acme',text:'x'.repeat(900),textLength:900,description:'x'.repeat(900),descriptionLength:900,descriptionSource:'json-ld'}} as LadderOutcome;
 await runRetryCycle({db,mode:'execution',providers:['a.example.org'],postingIds:[b],now:()=>new Date(T),log:()=>undefined,retrieve:async()=>{await db.exec("UPDATE retrieval_retries SET lease_owner='THIEF', lease_expires_at='2999-01-01T00:00:00.000Z' WHERE posting_id=?",[b]); stolen=true; return verified;}});
 const after=await getRetry(db,b); const liveness=Number((await db.query<{n:number}>("SELECT COUNT(*) AS n FROM job_liveness WHERE posting_id=? AND code='retrieval_verified'",[b]))[0].n);
 check(stolen&&after?.attemptCount===before&&liveness===0,'worker that loses the posting lease writes no verification or retry effects');
 await releaseLease(db,b,'THIEF'); await db.close();
} finally { rmSync(dir,{recursive:true,force:true}); }
