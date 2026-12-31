import { pass, fail } from './helpers.mjs';
import { providerApiFor, providerExecutor } from '../src/retrieval-executors.ts';
import { createHostPacer, retrieveJobContent, type StageExecutor } from '../src/retrieval-ladder.ts';

const check = (ok: boolean, what: string, detail?: unknown) => ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
const URL = 'https://www.linkedin.com/jobs/view/senior-back-end-developer-at-rumble-4450823282?trk=email';
const PUBLIC = 'https://www.linkedin.com/jobs/view/4450823282';
const HTML = `<html><head><link rel="canonical" href="${PUBLIC}"></head><body>
<h2 class="top-card-layout__title">Senior Back-End Developer</h2>
<a class="topcard__org-name-link">Rumble</a>
<div class="show-more-less-html__markup">${'Build reliable backend systems and APIs. '.repeat(18)}</div>
</body></html>`;

try {
  console.log('\nLinkedIn is a first-party provider Adapter');
  const api = providerApiFor(URL, 'Rumble');
  check(api?.apiUrl === PUBLIC, 'LinkedIn job identity maps to the canonical public detail page', api?.apiUrl);

  let calls = 0;
  const exec = providerExecutor({ timeoutMs: 1000, fetchImpl: (async (url: string | URL | Request) => {
    calls++;
    check(String(url) === PUBLIC, 'provider fetch requests the canonical LinkedIn job URL');
    return new Response(HTML, { status: 200, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch });
  const out = await exec.run(URL, { url: URL, title: 'Senior Back-End Developer', company: 'Rumble' } as never);
  check(calls === 1 && out.httpStatus === 200 && out.page?.identifier === '4450823282', 'LinkedIn Adapter returns id-bound provider evidence', out);
  check(out.page?.descriptionSource === 'linkedin-markup' && (out.page.descriptionLength ?? 0) >= 200 && out.page.company === 'Rumble', 'existing shared HTML extractor provides structured LinkedIn description/company', out.page);

  console.log('\nLinkedIn provider evidence stops the generic ladder');
  let genericCalls = 0;
  const generic: StageExecutor = { stage: 'http', applies: () => true, run: async () => { genericCalls++; throw new Error('generic stage must not run'); } };
  const ladder = await retrieveJobContent(
    { posting: { url: URL, title: 'Senior Back-End Developer', company: 'Rumble' } },
    { executors: [exec, generic], policy: { minSpacingMs: () => 0, retryAfterCeilingSeconds: 0 }, pacer: createHostPacer(() => Date.now(), async () => undefined), sleep: async () => undefined },
  );
  check(ladder.accepted && ladder.stage === 'provider' && genericCalls === 0, 'verified LinkedIn Adapter result never falls through to generic HTTP/browser', ladder);

  console.log('\n429 remains provider admission evidence');
  const limited = await providerExecutor({ timeoutMs: 1000, fetchImpl: (async () => new Response('', { status: 429, headers: { 'retry-after': '37' } })) as typeof fetch }).run(URL, { url: URL, title: 'Senior Back-End Developer', company: 'Rumble' } as never);
  check(limited.httpStatus === 429 && limited.retryAfterSeconds === 37 && limited.page === null, 'LinkedIn Adapter preserves 429 + Retry-After for the canonical retry/admission owner', limited);
} catch (e) {
  fail(e instanceof Error ? e.stack ?? e.message : String(e));
}
