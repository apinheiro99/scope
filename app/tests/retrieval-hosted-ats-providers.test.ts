// The provider rung for the job boards whose posting page is rendered in the browser: ADP, UKG Pro and Dayforce.
// Injected fetch, synthetic payloads, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jobIdentity } from '../src/posting-identity.ts';
import { providerApiFor, providerExecutor } from '../src/retrieval-executors.ts';

const reply = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
const run = (url: string, fetchImpl: typeof fetch) => providerExecutor({ timeoutMs: 1000, fetchImpl }).run(url, { url, title: 'Data Analyst', company: 'acme' } as never);
const body = '<p>Analyze the <b>data</b>.</p>';

const ADP = 'https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=c-1&ccId=19000101_000001&lang=en_US&jobId=563811';
const UKG = 'https://recruiting2.ultipro.com/acm1000/JobBoard/628e6d3a-bfb3-4c6b-aac5-18f8077d4770/OpportunityDetail?opportunityId=14605ac3-a869-4da0-8eda-c8f458a2fa87';
const DAYFORCE = 'https://jobs.dayforcehcm.com/en-US/acme/CANDIDATEPORTAL/jobs/23271';

const ukgPage = (o: unknown) => `<script>\n  var opportunity = new US.Opportunity.CandidateOpportunityDetail(${JSON.stringify(o)});\n</script>`;
const dayforcePage = (jobData: unknown) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { jobData } } })}</script>`;

test('each job URL has its own identity', () => {
  assert.equal(jobIdentity(ADP)?.key, 'adp:c-1:563811');
  assert.equal(jobIdentity(UKG)?.key, 'ukg:acm1000:14605ac3-a869-4da0-8eda-c8f458a2fa87');
  assert.equal(jobIdentity(DAYFORCE)?.key, 'dayforce:acme:23271');
  assert.equal(jobIdentity('https://jobs.dayforcehcm.com/acme/CANDIDATEPORTAL/jobs/23271')?.key, 'dayforce:acme:23271');
  assert.equal(jobIdentity('https://jobs.dayforcehcm.com/en-US/acme/CANDIDATEPORTAL'), null);
});

test('ADP reads one requisition from the career centre API; an empty answer means gone', async () => {
  assert.equal(providerApiFor(ADP)?.apiUrl, 'https://workforcenow.adp.com/mascsr/default/careercenter/public/events/staffing/v1/job-requisitions/563811?cid=c-1&ccId=19000101_000001&lang=en_US');
  const ok = await run(ADP, reply(JSON.stringify({ requisitionTitle: 'Data Analyst', requisitionDescription: body })));
  assert.equal(ok.page?.titles[0], 'Data Analyst');
  assert.match(ok.page?.description ?? '', /Analyze the data/);
  assert.equal(ok.finalUrl, ADP);
  assert.equal((await run(ADP, reply(JSON.stringify({ requisitionLocations: [] })))).httpStatus, 404);
});

test('UKG reads the opportunity embedded in the page; a page without it is inconclusive', async () => {
  const ok = await run(UKG, reply(ukgPage({ Title: 'Data Analyst', Description: body })));
  assert.equal(ok.page?.titles[0], 'Data Analyst');
  assert.match(ok.page?.description ?? '', /Analyze the data/);
  assert.equal(ok.finalUrl, UKG);
  const changed = await run(UKG, reply('<html>no opportunity here</html>'));
  assert.equal(changed.failed, true);
});

test('Dayforce reads the job data embedded in the page; a 404 means gone', async () => {
  const jobData = { jobTitle: 'Data Analyst', jobPostingContent: { jobDescriptionHeader: '<p>About us</p>', jobDescription: body, jobDescriptionFooter: '' } };
  const ok = await run(DAYFORCE, reply(dayforcePage(jobData)));
  assert.equal(ok.page?.titles[0], 'Data Analyst');
  assert.match(ok.page?.description ?? '', /About us[\s\S]*Analyze the data/);
  assert.equal(ok.page?.company, 'acme');
  assert.equal((await run(DAYFORCE, reply('', 404))).httpStatus, 404);
  assert.equal((await run(DAYFORCE, reply('<html></html>'))).failed, true);
});
