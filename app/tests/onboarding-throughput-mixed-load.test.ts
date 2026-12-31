// Integrated synthetic load for the redesigned onboarding queues: many providers, mixed 200/429/5xx, no lane-wide throttle.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { runRetryCycle } from '../src/retrieval-retry-worker.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';
import { getRetry } from '../src/retrieval-retry-store.ts';
import { pass, fail, rmSync } from './helpers.mjs';

const check=(ok:boolean,what:string)=>ok?pass(what):fail(what);
const dir=mkdtempSync(join(tmpdir(),'scope-mixed-load-'));
const T='2026-12-02T00:40:00.000Z';
const snap={contentType:'text/plain',sourceMethod:'ats-api',payload:null,captureStatus:'success' as const};
const page={structured:true,titles:['Engineer'],company:'Acme',text:'Build systems. '.repeat(80),textLength:1100,description:'Build systems. '.repeat(80),descriptionLength:1100,descriptionSource:'json-ld' as const};
const verified: LadderOutcome={outcome:'verified',accepted:true,stage:'http',reason:'title_match',retrievalUrl:'u',attempts:[],page} as LadderOutcome;
const limited: LadderOutcome={outcome:'rate_limited',accepted:false,stage:'http',reason:'http_429',retrievalUrl:'u',attempts:[],retryAfterSeconds:60} as LadderOutcome;
const failed: LadderOutcome={outcome:'unavailable',accepted:false,stage:'http',reason:'request_failed',retrievalUrl:'u',attempts:[]} as LadderOutcome;
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
try {
  const db=new DbDriver(join(dir,'load.db'));
  const providers=[...Array(12)].map((_,i)=>`p${i}.example.org`);
  const ids=new Map<string,number[]>();
  for(const provider of providers){
    const a:number[]=[];
    for(let n=0;n<5;n++){
      const id=(await enrichPosting(db,{origin:'ats',url:`https://${provider}/jobs/${n}`,provider:'x',company:'Acme',title:'Engineer',snapshot:snap})).postingId!;
      await db.query("UPDATE retrieval_retries SET provider=?,attempt_count=1,next_retry_at=? WHERE posting_id=?",[provider,T,id]);
      a.push(id);
    }
    ids.set(provider,a);
  }

  let live=0,peak=0,calls=0;
  const started=performance.now();
  const result=await runRetryCycle({
    db, mode:'retry', capacityLimit:6, now:()=>new Date(T), log:()=>undefined,
    retrieve:async(req)=>{
      live++; peak=Math.max(peak,live); calls++;
      await sleep(12);
      live--;
      const host=new URL(req.posting.url).hostname;
      if(host==='p8.example.org'||host==='p9.example.org') return limited;
      if(host==='p10.example.org'||host==='p11.example.org') return failed;
      return verified;
    },
  });
  const elapsed=performance.now()-started;

  const good=[...Array(8)].map((_,i)=>`p${i}.example.org`);
  const goodRemaining=Number((await db.query<{n:number}>(`SELECT COUNT(*) AS n FROM retrieval_retries WHERE provider IN (${good.map(()=>'?').join(',')})`,good))[0].n);
  check(goodRemaining===0&&result.verified===40,'40 healthy postings drain completely under mixed load');
  check(peak>=2&&peak<=16,`mixed providers overlap without serializing the cycle (peak=${peak}; elapsed ${elapsed.toFixed(0)}ms is diagnostic only, never a wall-clock correctness gate)`);

  for(const provider of ['p8.example.org','p9.example.org']){
    const rows=await Promise.all(ids.get(provider)!.map(id=>getRetry(db,id)));
    const throttled=rows.filter(r=>r?.status==='throttled');
    check(throttled.length>=1&&throttled.every(r=>r?.nextRetryAt&&r.nextRetryAt>T),`${provider}: 429 delays affected posting(s) with their own next_retry_at`);
  }
  for(const provider of ['p10.example.org','p11.example.org']){
    const rows=await Promise.all(ids.get(provider)!.map(id=>getRetry(db,id)));
    const attempted=rows.filter(r=>(r?.attemptCount??0)>1);
    check(attempted.length>=1&&attempted.every(r=>r?.status==='pending'&&r.nextRetryAt!==null&&r.nextRetryAt>T),`${provider}: attempted 5xx/request failures receive posting-level backoff without blocking healthy providers`);
  }
  const runtimeCols=new Set((await db.query<{c:string}>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='lane_strategy_runtime'")).map(r=>r.c));
  check(!runtimeCols.has('next_slot_at')&&!runtimeCols.has('next_eligible_at'),'mixed load creates no lane-wide timing state');
  check((await db.query("SELECT to_regclass('retrieval_provider_cooldowns') AS r"))[0].r==null,'mixed load has no legacy provider cooldown table');
  check(calls>=44&&calls<=60,'load actually exercised healthy, throttled and failing providers');
  await db.close();
} finally { rmSync(dir,{recursive:true,force:true}); }
