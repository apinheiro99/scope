// tests/retrieval-url-forms.test.ts — Taiga SCOPE Story #453 (PO report: postings shown as no_job_page that open fine):
// the iCIMS iframe form and the Greenhouse board embedded in a company page. Injected fetch, no network.
import { pass, fail } from './helpers.mjs';
import { deriveRetrievalUrl } from '../src/retrieval-ladder.ts';
import { providerApiFor, providerExecutor } from '../src/retrieval-executors.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));

check(deriveRetrievalUrl('https://careers-bcore.icims.com/jobs/3191/software-engineer/job') === 'https://careers-bcore.icims.com/jobs/3191/software-engineer/job?in_iframe=1', 'an iCIMS job is requested in its iframe form');
check(deriveRetrievalUrl('https://careers-bcore.icims.com/jobs/3191/software-engineer/job?in_iframe=1') === 'https://careers-bcore.icims.com/jobs/3191/software-engineer/job?in_iframe=1', 'an iframe form is left as it is');
check(deriveRetrievalUrl('https://careers-x.icims.com/jobs/search?ss=1') === 'https://careers-x.icims.com/jobs/search?ss=1', 'an iCIMS listing is not rewritten');

const api = providerApiFor('https://www.agero.com/available-jobs?gh_jid=8747416002');
check(api?.apiUrl === 'https://boards-api.greenhouse.io/v1/boards/agero/jobs/8747416002' && api.guessed === true && api.slug === 'agero', 'a company page with gh_jid asks the Greenhouse board named like the domain');
check(providerApiFor('https://example.com/careers?gh_jid=abc') === null, 'a non-numeric gh_jid is ignored');

const run = async (status: number) => {
  const exec = providerExecutor({ timeoutMs: 1000, fetchImpl: (async () => new Response(JSON.stringify({ id: 8747416002, title: 'Big Data Engineer', company_name: 'Agero', content: '&lt;p&gt;Real job.&lt;/p&gt;', absolute_url: 'https://x/j' }), { status })) as never });
  return exec.run('https://www.agero.com/available-jobs?gh_jid=8747416002', { url: 'https://www.agero.com/available-jobs?gh_jid=8747416002', title: 'Big Data Engineer', company: null });
};
const ok = await run(200);
check(ok.page?.description === 'Real job.' && ok.page.identifier === '8747416002', 'the board answer becomes the page, with the structured description');
const refused = await run(404);
check(refused.failed === true && refused.httpStatus === null && refused.page === null, 'a refused guess is inconclusive (falls through), never "the job is gone"');

// Workday: 403 S22 on the single-job endpoint is "gone" only when the tenant search no longer lists the requisition.
const wdUrl = 'https://cdk.wd1.myworkdayjobs.com/cdk/job/Austin-TX-USA/Staff-Software-Engineer_JR9280';
const wdRun = async (listedTotal: number, statusOnSearch = 200) => {
  const calls: string[] = [];
  const exec = providerExecutor({ timeoutMs: 1000, fetchImpl: (async (u: string) => {
    calls.push(String(u));
    if (String(u).includes('/job/')) return new Response(JSON.stringify({ errorCode: 'S22', httpStatus: 403, message: 'permission denied' }), { status: 403 });
    return new Response(JSON.stringify({ total: listedTotal }), { status: statusOnSearch });
  }) as never });
  return exec.run(wdUrl, { url: wdUrl, title: 'Staff Software Engineer', company: null });
};
const challenge429Exec = providerExecutor({ timeoutMs: 1000, fetchImpl: (async () => new Response('<html>challenge</html>', { status: 429, headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' } })) as never });
const challenge429 = await challenge429Exec.run(wdUrl, { url: wdUrl, title: 'Staff Software Engineer', company: null });
check(challenge429.httpStatus === 429 && challenge429.challenged === true, 'Workday provider transport preserves cf-mitigated challenge evidence even when Cloudflare uses HTTP 429');
const gone = await wdRun(0);
check(gone.httpStatus === 404 && gone.page === null, 'Workday 403 S22 with the requisition absent from the tenant search is gone (404)');
const listed = await wdRun(1);
check(listed.failed === true && listed.httpStatus === null, 'Workday 403 S22 with the requisition still listed is inconclusive');
const searchDown = await wdRun(0, 500);
check(searchDown.failed === true, 'a failing search never proves the job gone');
