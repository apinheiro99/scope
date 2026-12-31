// Specialized worker-capacity parity contract (ADR-0093 / STD-0006):
// GET /onboarding/pool and scope_onboarding_pool expose the same four-class capacity/claim truth.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';

const sandbox = createSandbox('pool-claims-contract-');
const ENV_KEYS = ['SCOPE_DB', 'SCOPE_LOG_DIR', 'SCOPE_BACKUP_DIR'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.SCOPE_DB = join(sandbox, 'scope-test.db');
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');
process.env.SCOPE_BACKUP_DIR = join(sandbox, 'backups');
const load = (rel: string) => import(pathToFileURL(join(ROOT, rel)).href);
const { buildServer } = await load('src/observability-api/server.ts');
const { getDriver, resetDbForTests } = await load('src/observability-api/db.ts');
const { buildMcpHttpServer } = await load('src/scope-mcp/server.ts');
const { enrichPosting } = await load('src/posting-enrichment.ts');
const { setOnboardingState } = await load('tests/support/lane-state-fixture.ts');
const { setOnboardingWorkerMaxima } = await load('src/onboarding-worker-policy.ts');
resetDbForTests();
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));

const api = buildServer();
await api.listen({ port: 0, host: '127.0.0.1' });
const apiBase = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`;
const TOKEN = 'not-a-pool-claims-token-0123456789';
const mcp = buildMcpHttpServer({ host: '127.0.0.1', port: 0, apiUrl: apiBase, token: TOKEN });
await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
const mcpBase = `http://127.0.0.1:${(mcp.address() as { port: number }).port}`;
const viaMcp = async () => {
  const res = await fetch(`${mcpBase}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scope_onboarding_pool', arguments: {} } }),
  });
  const body = (await res.json()) as { result: { content: { text: string }[] } };
  return (JSON.parse(body.result.content[0].text) as { data: PoolPayload }).data;
};

type Kind = 'execution'|'discovery'|'heavy'|'retry';
type PoolPayload = {
  maxima: Record<Kind, number>;
  classes: Record<Kind, { max:number; active:number; dispatching:number; free:number; overCapacity:number }>;
  active: { provider:string; workerId:string; workerClass:Kind; lane:string|null; postingId:number|null }[];
};

try {
  const db = getDriver();
  const now = new Date(); const iso = now.toISOString(); const exp = new Date(now.getTime() + 600_000).toISOString();
  await setOnboardingWorkerMaxima(db, { execution: 2, discovery: 3, heavy: 1, retry: 2 }, iso);
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'fixture' });
  const snap = { contentType:'text/plain', sourceMethod:'ats-api', payload:null, captureStatus:'success' as const };
  const mk = async (n:number, attempts:number, exhausted=false) => {
    const id=(await enrichPosting(db,{origin:'ats',url:`https://boards.greenhouse.io/job/${n}`,provider:'greenhouse',company:'Acme',title:`Role ${n}`,snapshot:snap})).postingId!;
    await db.query("UPDATE retrieval_retries SET provider='boards.greenhouse.io',attempt_count=?,retry_exhausted=?,next_retry_at=? WHERE posting_id=?",[attempts,exhausted,iso,id]);
    return id;
  };
  const ex=await mk(1,0), re=await mk(2,2), he=await mk(3,4,true);
  const claim=async(provider:string,workerId:string)=>db.exec('INSERT INTO onboarding_lane_claims(provider,worker_id,claimed_at,expires_at) VALUES(?,?,?,?)',[provider,workerId,iso,exp]);
  await claim(`posting:${ex}`,'pool-execution-w1');
  await claim('unknown.example.org','pool-discovery-w1');
  await claim(`heavy:${he}`,'pool-heavy-w1');
  await claim(`retry:${re}`,'pool-retry-w1');
  await claim('maintenance:revalidation','pool-retry-w2');

  const direct = (await (await fetch(`${apiBase}/onboarding/pool`)).json()) as { status:string; data:PoolPayload };
  check(direct.status==='ok','GET /onboarding/pool returns the specialized capacity view');
  check(JSON.stringify(direct.data.maxima)===JSON.stringify({execution:2,discovery:3,heavy:1,retry:2}),'four independent maxima come from the canonical worker settings owner');
  check(direct.data.classes.execution.active===1 && direct.data.classes.execution.free===1,'Execution capacity reconciles independently');
  check(direct.data.classes.discovery.active===1 && direct.data.classes.discovery.free===2,'Discovery capacity reconciles independently');
  check(direct.data.classes.heavy.active===1 && direct.data.classes.heavy.free===0,'Heavy capacity reconciles independently');
  check(direct.data.classes.retry.active===2 && direct.data.classes.retry.free===0,'Retry includes Retry-owned maintenance inside the same class cap');
  const by=(id:string)=>direct.data.active.find((c)=>c.provider===id)!;
  check(by(`posting:${ex}`).workerClass==='execution' && by(`posting:${ex}`).postingId===ex && by(`posting:${ex}`).lane==='greenhouse-api','posting claim resolves to Execution and the canonical lane');
  check(by('unknown.example.org').workerClass==='discovery' && by('unknown.example.org').lane==='unknown.example.org','unprefixed lane claim is Discovery');
  check(by(`heavy:${he}`).workerClass==='heavy' && by(`heavy:${he}`).postingId===he,'Heavy claim is first-class and posting-owned');
  check(by(`retry:${re}`).workerClass==='retry' && by(`retry:${re}`).postingId===re,'Retry claim is first-class and posting-owned');
  check(by('maintenance:revalidation').workerClass==='retry' && by('maintenance:revalidation').lane===null,'maintenance consumes Retry capacity and is not a fifth pool');

  const tool=await viaMcp();
  const normalize=(x:PoolPayload)=>JSON.stringify({maxima:x.maxima,classes:x.classes,active:x.active.map(c=>({p:c.provider,w:c.workerClass,l:c.lane,i:c.postingId})).sort((a,b)=>a.p.localeCompare(b.p))});
  check(normalize(tool)===normalize(direct.data),'API and MCP expose the same specialized capacity/claim payload');
} finally {
  await api.close(); await new Promise<void>((r)=>mcp.close(()=>r()));
  for (const k of ENV_KEYS) { if (savedEnv[k]===undefined) delete process.env[k]; else process.env[k]=savedEnv[k]; }
  releaseSandbox?.(sandbox);
}
