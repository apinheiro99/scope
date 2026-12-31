// Specialized worker-maxima setting contract (ADR-0093 / STD-0006): one canonical writer/reader for all four classes.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { DEFAULT_WORKER_MAX, readOnboardingWorkerMaxima, setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';
import { getPoolWorkers } from '../src/onboarding-pool-workers.ts';

const check=(ok:boolean,w:string)=>ok?pass(w):fail(w);
const dir=mkdtempSync(join(tmpdir(),'scope-worker-maxima-')); const NOW='2026-10-14T12:00:00.000Z';
try {
 const db=new DbDriver(join(dir,'s.db'));
 check(JSON.stringify(await readOnboardingWorkerMaxima(db))===JSON.stringify(DEFAULT_WORKER_MAX),'missing rows resolve through the canonical specialized defaults');
 const ok=await setOnboardingWorkerMaxima(db,{execution:3,discovery:5,heavy:6,retry:1},NOW);
 check(ok.kind==='ok','a valid asymmetric set of four class maxima is accepted');
 const read=await readOnboardingWorkerMaxima(db);
 check(JSON.stringify(read)===JSON.stringify({execution:3,discovery:5,heavy:6,retry:1}),'the canonical reader returns exactly the stored class maxima');
 const workers=await getPoolWorkers(db,NOW);
 check(JSON.stringify(workers.maxima)===JSON.stringify(read),'worker read model consumes the same canonical maxima immediately');
 for (const [kind,bad] of [['execution',0],['discovery',11],['heavy',2.5],['retry','abc']] as const) {
   check((await setOnboardingWorkerMaxima(db,{[kind]:bad},NOW)).kind==='invalid',`invalid ${kind} maximum ${String(bad)} is rejected`);
 }
 check(JSON.stringify(await readOnboardingWorkerMaxima(db))===JSON.stringify(read),'rejected values change nothing');
 check(!('pool' in workers),'no shared-pool size survives in the worker read model');
 await db.close();
} finally { rmSync(dir,{recursive:true,force:true}); }
