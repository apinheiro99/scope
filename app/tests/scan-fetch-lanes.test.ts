// tests/scan-fetch-lanes.test.ts — boards behind one shared rate limiter (Workday) are fetched one at a time; the rest stay parallel.
import { pass, fail } from './helpers.mjs';
import { defaultDeps } from '../src/ats-source-discovery.ts';
import { fetchInLanes } from '../src/scan/fetch-lanes.ts';

const check = (ok: boolean, what: string, extra?: unknown) => (ok ? pass(what) : fail(`${what} ${extra === undefined ? '' : JSON.stringify(extra)}`));

try {
  const running: Record<string, number> = {};
  const peak: Record<string, number> = {};
  const done: string[] = [];
  const task = (providerId: string, name: string) => ({
    providerId,
    run: async () => {
      running[providerId] = (running[providerId] ?? 0) + 1;
      peak[providerId] = Math.max(peak[providerId] ?? 0, running[providerId]);
      await new Promise((r) => setTimeout(r, 5));
      running[providerId] -= 1;
      done.push(name);
    },
  });
  await fetchInLanes([...[1, 2, 3, 4].map((i) => task('workday', `w${i}`)), ...[1, 2, 3, 4].map((i) => task('greenhouse', `g${i}`))], 3);
  check(peak.workday === 1, 'Workday tenants never run at the same time', peak);
  check(peak.greenhouse === 3, 'other providers keep the normal concurrency', peak);
  check(done.length === 8, 'every board is fetched', done);

  // Confirming a proposed Workday source asks for one page only: the whole board is the scan's job.
  let requests = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { requests += 1; return new Response(JSON.stringify({ total: 500, jobPostings: [{ title: 'Engineer', externalPath: '/job/x/Engineer_R1' }] })); }) as typeof fetch;
  try {
    const probe = await (await defaultDeps()).probe({ company: 'Acme', provider: 'workday', endpoint: 'https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/ext/jobs', careersUrl: null });
    check(probe.ok && requests === 1, 'the probe of a Workday source sends one request', { probe, requests });
  } finally { globalThis.fetch = realFetch; }
} catch (e) {
  fail(`unexpected exception: ${(e as Error).stack}`);
}
