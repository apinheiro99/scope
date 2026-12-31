// tests/retrieval-ladder.test.ts — Taiga SCOPE Story #449 / Task #461, ADR-0060. Stage order, fallthrough, pacing, 429, guard
// rejection, retrieval-URL derivation. Fake executors, fake clock, fake fetch: no network, no browser, no database.
import { pass, fail } from './helpers.mjs';
import { createHostPacer, deriveRetrievalUrl, retrieveJobContent, type LadderDeps, type LadderStage, type StageExecutor, type StageResponse } from '../src/retrieval-ladder.ts';
import { browserExecutor, httpExecutor, providerApiFor, providerExecutor } from '../src/retrieval-executors.ts';
import { extractPageFields } from '../src/retrieval-page-fields.ts';
import type { RetrievedPageFields } from '../src/posting-identity-guard.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const POSTING = { url: 'https://www.linkedin.com/comm/jobs/view/4450823282?trk=eml', title: 'Senior Back-End Developer', company: 'Rumble' };
const PUBLIC = 'https://www.linkedin.com/jobs/view/4450823282';

const page = (over: Partial<RetrievedPageFields> = {}): RetrievedPageFields => ({
  structured: true, titles: ['Senior Back-End Developer'], company: 'Rumble', text: '', textLength: 3000, descriptionLength: 1200, descriptionSource: 'linkedin-markup', ...over,
});
const good = (): StageResponse => ({ retrievalUrl: PUBLIC, finalUrl: PUBLIC, httpStatus: 200, page: page() });
const wrongJob = (): StageResponse => ({ retrievalUrl: PUBLIC, finalUrl: PUBLIC, httpStatus: 200, page: page({ titles: ['Financial Advisor'], company: 'TD' }) });
const challenge = (): StageResponse => ({ retrievalUrl: PUBLIC, finalUrl: PUBLIC, httpStatus: 403, challenged: true, page: page({ structured: false, titles: ['Just a moment...'], descriptionLength: 0, descriptionSource: null, textLength: 16 }) });
const tooMany = (retryAfter: number | null = null): StageResponse => ({ retrievalUrl: PUBLIC, finalUrl: PUBLIC, httpStatus: 429, page: null, retryAfterSeconds: retryAfter });
const challenged429 = (): StageResponse => ({ ...challenge(), httpStatus: 429 });
const shell = (): StageResponse => ({ retrievalUrl: PUBLIC, finalUrl: 'https://www.linkedin.com/jobs/search', httpStatus: 200, page: page({ structured: false, titles: ['Jobs'], descriptionLength: 0, descriptionSource: null, textLength: 900 }) });
const expired = (): StageResponse => ({ retrievalUrl: PUBLIC, finalUrl: 'https://www.linkedin.com/jobs/search?trk=expired_jd_redirect', httpStatus: 200, page: page({ structured: false, titles: ['Jobs'], descriptionLength: 0, descriptionSource: null }) });

interface Fake { exec: StageExecutor; calls: string[] }
function fake(stage: LadderStage, responses: Array<StageResponse | Error>, extra: Partial<StageExecutor> = {}): Fake {
  const calls: string[] = [];
  let i = 0;
  const exec: StageExecutor = {
    stage, applies: () => true, run: async (url) => { calls.push(url); const r = responses[Math.min(i++, responses.length - 1)]; if (r instanceof Error) throw r; return r; }, ...extra,
  };
  return { exec, calls };
}
const deps = (execs: Fake[], sleeps: number[] = []): LadderDeps => {
  let t = 0;
  const sleep = async (ms: number) => { sleeps.push(ms); t += ms; };
  return { executors: execs.map((e) => e.exec), policy: { minSpacingMs: () => 0, retryAfterCeilingSeconds: 60 }, pacer: createHostPacer(() => t, sleep), sleep };
};

try {
  console.log('\nresume re-judges a stage that did not apply when the row was parked (Task #607)');
  {
    const prov = fake('provider', [good()]);
    const http = fake('http', [good()]);
    const resumeAfterNa = { stage: 'firefox' as const, attempts: [{ stage: 'provider' as const, ran: false, outcome: null, reason: 'not_applicable' }, { stage: 'http' as const, ran: true, outcome: 'listing_or_expired' as const, reason: 'no_job_page' }], best: { outcome: 'listing_or_expired' as const, reason: 'no_job_page', stage: 'http' as const } };
    const o = await retrieveJobContent({ posting: POSTING, resume: resumeAfterNa }, deps([prov, http]));
    check(prov.calls.length === 1 && http.calls.length === 0 && o.outcome === 'verified', 'a provider stage that was not_applicable is run on resume once it applies; the completed http stage is not repeated', { prov: prov.calls.length, http: http.calls.length, o: o.outcome });
    check(o.attempts.filter((a) => a.stage === 'provider').length === 1 && o.attempts.find((a) => a.stage === 'provider')?.ran === true, 'the stale not_applicable attempt is replaced, not duplicated', o.attempts);
    const prov2 = fake('provider', [good()]);
    const resumeRan = { ...resumeAfterNa, attempts: [{ stage: 'provider' as const, ran: true, outcome: 'unavailable' as const, reason: 'http_404' }, resumeAfterNa.attempts[1]] };
    await retrieveJobContent({ posting: POSTING, resume: resumeRan }, deps([prov2, fake('http', [good()])]));
    check(prov2.calls.length === 0, 'a stage that really ran before the yield is still not repeated');
    const provNa: Fake = fake('provider', [good()], { applies: () => false });
    await retrieveJobContent({ posting: POSTING, resume: resumeAfterNa }, deps([provNa, fake('http', [good()])]));
    check(provNa.calls.length === 0, 'a stage that still does not apply stays skipped');
  }

  console.log('\nlive method-stage checkpoint (Task #708)');
  {
    const seen: string[] = [];
    const p = fake('provider', [challenge()]); const h = fake('http', [challenge()]); const f = fake('firefox', [good()]);
    const o = await retrieveJobContent({ posting: POSTING, onStage: (s) => { seen.push(s); } }, deps([p, h, f]));
    check(JSON.stringify(seen) === JSON.stringify(['provider', 'http', 'firefox']) && o.outcome === 'verified',
      'onStage reports each method right before it runs, in ladder order, until the one that settles (current stage, not only the final one)');
    const inflight: string[] = [];
    const slow = fake('http', [good()]);
    await retrieveJobContent({ posting: POSTING, onStage: (s) => { inflight.push(`stage:${s}`); } }, { ...deps([slow]), executors: [{ ...slow.exec, run: async (u, pst) => { inflight.push('run'); return slow.exec.run(u, pst); } }] });
    check(inflight[0] === 'stage:http' && inflight[1] === 'run', 'the checkpoint is written BEFORE the executor runs (live, not retroactive)');
    const boom = fake('http', [good()]);
    const o2 = await retrieveJobContent({ posting: POSTING, onStage: () => { throw new Error('telemetry down'); } }, deps([boom]));
    check(o2.outcome === 'verified', 'a failing telemetry sink never changes the verdict');
  }

  console.log('\nactive recipe annotates the evidence, never the verdict');
  {
    const ok = fake('http', [{ ...good(), page: page({ text: 'This job is no longer available' }) }]);
    const d = { ...deps([ok]), recipe: { ref: { id: 7, version: 2 }, spec: { schemaVersion: 1, provider: 'www.linkedin.com', steps: [
      { op: 'signal', name: 'expired_text_explicit', contains: 'no longer available' }, { op: 'extract', field: 'req', pattern: 'REQ-(\\d+)' }] } } };
    const o = await retrieveJobContent({ posting: POSTING }, d);
    check(o.evidence?.diagnosis === 'ok', 'the evidence carries the diagnosis class');
    check(o.outcome === 'verified' && o.evidence?.recipe?.id === 7 && o.evidence.recipe.version === 2, 'the evidence carries recipe id/version and the guard verdict is unchanged');
    check(o.evidence?.recipeReading?.signals.includes('expired_text_explicit') === true && o.evidence.recipeReading.missing.includes('req'), 'what the recipe read (signal shown, field missing) is recorded as evidence');
  }

  console.log('\nsubmitted Strategy (Task #893): executed by the ladder, attributed by fingerprint, never as a recipe id/version');
  {
    const ok = fake('http', [{ ...good(), page: page({ text: 'This job is no longer available' }) }]);
    const d = { ...deps([ok]), recipe: { ref: { fingerprint: 'abc123' }, spec: { schemaVersion: 1, provider: 'www.linkedin.com', steps: [
      { op: 'signal', name: 'submitted_signal', contains: 'no longer available' }] } } };
    const o = await retrieveJobContent({ posting: POSTING }, d);
    check(o.evidence?.recipeReading?.signals.includes('submitted_signal') === true, 'the submitted spec itself read the page (its own signal is in the evidence)');
    check(o.outcome === 'verified' && JSON.stringify(o.evidence?.recipe) === JSON.stringify({ fingerprint: 'abc123' }), 'the evidence is attributed to the Strategy fingerprint (no fake id/version) and the guard verdict is unchanged');
  }

  console.log('\nexpiry evidence keeps a labelled excerpt');
  {
    const gone = fake('http', [{ retrievalUrl: PUBLIC, finalUrl: PUBLIC, httpStatus: 200, page: page({ structured: false, titles: ['Jobs'], descriptionLength: 0, text: 'This job is no longer available. '.repeat(40) }) }]);
    const o = await retrieveJobContent({ posting: POSTING }, deps([gone]));
    check(o.evidence?.expiryEvidence === true ? (o.evidence.excerpt?.length ?? 0) > 0 && o.evidence.excerpt!.length <= 600 : o.evidence?.excerpt === undefined, 'an expiry verdict keeps a bounded excerpt; other verdicts keep none');
    const ok = await retrieveJobContent({ posting: POSTING }, deps([fake('http', [good()])]));
    check(ok.evidence?.excerpt === undefined, 'a verified page keeps no excerpt');
  }

  console.log('\nRetrieval URL');
  check(deriveRetrievalUrl(POSTING.url) === PUBLIC && deriveRetrievalUrl('https://example.com/jobs/1') === 'https://example.com/jobs/1', 'LinkedIn comm/ form is requested in its public form; other URLs are unchanged');
  const stored = { ...POSTING };
  const p = fake('http', [good()]);
  const r = await retrieveJobContent({ posting: stored }, deps([p]));
  check(p.calls[0] === PUBLIC && JSON.stringify(stored) === JSON.stringify(POSTING) && r.retrievalUrl === PUBLIC, 'the stored URL and facts are untouched; the derived URL is what is requested', { calls: p.calls });

  console.log('\nStage order and fallthrough');
  const prov = fake('provider', [good()], { applies: () => false });
  const http = fake('http', [challenge()]);
  const ff = fake('firefox', [good()]);
  const wk = fake('webkit', [good()]);
  const o = await retrieveJobContent({ posting: POSTING }, deps([wk, ff, http, prov]));
  check(o.accepted && o.outcome === 'verified' && o.stage === 'firefox' && o.page != null, 'blocked at http falls through to firefox, which verifies; the page is returned', o);
  check(http.calls.length === 1 && ff.calls.length === 1 && wk.calls.length === 0 && prov.calls.length === 0, 'each stage runs at most once, a verified result stops the ladder, a not-applicable stage never runs');
  check(JSON.stringify(o.attempts.map((a) => [a.stage, a.outcome])) === JSON.stringify([['provider', null], ['http', 'blocked'], ['firefox', 'verified']]), 'attempt records follow the fixed order provider -> http -> firefox -> webkit', o.attempts);

  console.log('\n429 stops the ladder');
  const h429 = fake('http', [tooMany()]);
  const f2 = fake('firefox', [good()]);
  const o429 = await retrieveJobContent({ posting: POSTING }, deps([h429, f2]));
  check(o429.outcome === 'rate_limited' && !o429.accepted && f2.calls.length === 0 && o429.stage === 'http', '429 is rate_limited, never escalated to a browser and never "job gone"', o429);
  const c429 = fake('provider', [challenged429()]);
  const c429ff = fake('firefox', [good()]);
  const oc429 = await retrieveJobContent({ posting: POSTING }, deps([c429, c429ff]));
  check(oc429.outcome === 'verified' && oc429.stage === 'firefox' && c429ff.calls.length === 1 && oc429.attempts.some((a) => a.stage === 'provider' && a.outcome === 'blocked' && a.reason === 'challenge'), 'an explicit Cloudflare challenge signalled on HTTP 429 is blocked/challenge and falls through; a plain 429 remains rate_limited', oc429);
  const sleeps: number[] = [];
  const retry = fake('http', [tooMany(5), good()]);
  const oRetry = await retrieveJobContent({ posting: POSTING }, deps([retry], sleeps));
  check(oRetry.accepted && retry.calls.length === 2 && sleeps.includes(5000), 'a Retry-After within the ceiling is waited once and the http stage repeats once', { sleeps, o: oRetry.outcome });
  const long = fake('http', [tooMany(900)]);
  const oLong = await retrieveJobContent({ posting: POSTING }, deps([long, fake('firefox', [good()])]));
  check(oLong.outcome === 'rate_limited' && oLong.retryAfterSeconds === 900 && long.calls.length === 1, 'a Retry-After above the ceiling is not waited for; it is reported', oLong);
  const twice = fake('http', [tooMany(1), tooMany(1)]);
  const oTwice = await retrieveJobContent({ posting: POSTING }, deps([twice, fake('firefox', [good()])]));
  check(oTwice.outcome === 'rate_limited' && twice.calls.length === 2, 'a second 429 is final: one retry only');

  console.log('\nThe guard decides');
  const hw = fake('http', [wrongJob()]);
  const ffw = fake('firefox', [good()]);
  const ow = await retrieveJobContent({ posting: POSTING }, deps([hw, ffw]));
  check(ow.outcome === 'mismatch' && !ow.accepted && ow.page === undefined && ffw.calls.length === 0, 'wrong job: mismatch, nothing accepted, no page returned, no further stage', ow);
  const he = fake('http', [expired()]);
  const oe = await retrieveJobContent({ posting: POSTING }, deps([he, fake('firefox', [good()])]));
  check(oe.outcome === 'listing_or_expired' && oe.reason === 'expired_redirect' && oe.stage === 'http', 'an expired marker is final at the first stage', oe);
  const hs = fake('http', [shell()]);
  const fs = fake('firefox', [good()]);
  const os = await retrieveJobContent({ posting: POSTING }, deps([hs, fs]));
  check(os.accepted && fs.calls.length === 1, 'a listing shell is not final: a rendering stage may show the job', os);

  console.log('\nBlocked, unavailable and explicit outcomes');
  const all = await retrieveJobContent({ posting: POSTING }, deps([fake('http', [challenge()]), fake('firefox', [challenge()]), fake('webkit', [challenge()])]));
  check(all.outcome === 'blocked' && !all.accepted && all.attempts.filter((a) => a.ran).length === 3 && all.reason === 'challenge', 'every stage blocked => blocked with a reason', all);
  const noBrowser = (reason: string) => ({ presence: async () => ({ available: false, reason }) });
  const miss = await retrieveJobContent({ posting: POSTING }, deps([fake('http', [challenge()]), fake('firefox', [good()], noBrowser('firefox_browser_not_installed')), fake('webkit', [good()], noBrowser('webkit_libraries_not_provisioned'))]));
  check(miss.outcome === 'blocked' && miss.attempts.some((a) => a.stage === 'firefox' && !a.ran && a.reason === 'firefox_browser_not_installed'), 'a missing browser is a skipped stage with its reason, the ladder keeps its best result', miss);
  const best = await retrieveJobContent({ posting: POSTING }, deps([fake('http', [shell()]), fake('firefox', [{ retrievalUrl: PUBLIC, finalUrl: null, httpStatus: null, failed: true, page: null }])]));
  check(best.outcome === 'listing_or_expired', 'evidence of a job page outranks a later "unavailable"', best);
  const boom = await retrieveJobContent({ posting: POSTING }, deps([fake('http', [new Error('socket hang up')]), fake('firefox', [good()])]));
  check(boom.accepted && boom.attempts.some((a) => a.stage === 'http' && a.reason.startsWith('stage_error:')), 'an executor that throws is recorded and the ladder falls through', boom);
  const gone410 = await retrieveJobContent({ posting: POSTING }, deps([fake('http', [challenge()]), fake('firefox', [{ retrievalUrl: PUBLIC, finalUrl: PUBLIC, httpStatus: 410, page: page({ structured: false, titles: ['Gone'], descriptionLength: 0, descriptionSource: null, textLength: 20 }) }])]));
  check(gone410.outcome === 'unavailable' && gone410.reason === 'http_410' && gone410.stage === 'firefox', 'a final HTTP 410 from the stage that got through replaces an earlier challenge', gone410);
  const none = await retrieveJobContent({ posting: POSTING }, deps([]));
  check(none.outcome === 'unavailable' && none.reason === 'no_stage_ran' && none.stage === null, 'no stage ran => unavailable with a reason');
  const gone = await retrieveJobContent({ posting: POSTING }, deps([fake('http', [{ retrievalUrl: PUBLIC, finalUrl: PUBLIC, httpStatus: 404, page: page({ structured: false, titles: ['Page not found'], descriptionLength: 0, descriptionSource: null, textLength: 40 }) }]), fake('firefox', [good()])]));
  check(gone.outcome === 'unavailable' && gone.reason === 'http_404' && gone.attempts.filter((a) => a.ran).length === 1, 'an HTTP 404 with a document is final', gone);

  console.log('\nPacing');
  let t = 0;
  const waits: number[] = [];
  const pacer = createHostPacer(() => t, async (ms) => { waits.push(ms); t += ms; });
  await pacer.wait('a.com', 1000);
  t += 400;
  await pacer.wait('a.com', 1000);
  await pacer.wait('b.com', 1000);
  check(JSON.stringify(waits) === JSON.stringify([600]), 'the second request to the same host waits out the remaining spacing; another host does not wait', waits);
  const paced: number[] = [];
  let clock = 0;
  const d = deps([fake('http', [challenge()]), fake('firefox', [challenge()])]);
  d.policy = { minSpacingMs: () => 2000, retryAfterCeilingSeconds: 60 };
  d.pacer = createHostPacer(() => clock, async (ms) => { paced.push(ms); clock += ms; });
  await retrieveJobContent({ posting: POSTING }, d);
  check(paced.length === 1 && paced[0] === 2000, 'consecutive stages on one host are spaced by the caller policy', paced);

  console.log('\nExecutors');
  const html = `<html><head><title>Senior Back-End Developer | Rumble</title><script type="application/ld+json">{"@type":"JobPosting","title":"Senior Back-End Developer","identifier":{"value":"4450823282"},"hiringOrganization":{"name":"Rumble"},"description":"${'Build services. '.repeat(40)}"}</script></head><body></body></html>`;
  const fx = extractPageFields(html);
  check(fx.structured && fx.identifier === '4450823282' && fx.company === 'Rumble' && fx.descriptionSource === 'json-ld' && fx.descriptionLength >= 200, 'extractor: JSON-LD JobPosting', fx);
  const li = extractPageFields(`<html><title>x</title><h2 class="top-card-layout__title">Senior Back-End Developer</h2><a class="topcard__org-name-link">Rumble</a><div class="show-more-less-html__markup">${'Build services. '.repeat(30)}</div></html>`);
  check(li.structured && li.descriptionSource === 'linkedin-markup' && li.titles[0] === 'Senior Back-End Developer' && li.company === 'Rumble', 'extractor: LinkedIn public markup', li);
  const body = extractPageFields(`<html><title>Careers</title><body><p>${'Open roles at the company. '.repeat(60)}</p></body></html>`);
  check(!body.structured && body.descriptionSource === 'body-text' && extractPageFields('').descriptionLength === 0, 'extractor: body text fallback; an empty document has no description');

  const okFetch = (async (url: string) => new Response(html, { status: 200, headers: { 'retry-after': '7' } }) as Response & { url: string }) as unknown as typeof fetch;
  const hx = await httpExecutor({ timeoutMs: 1000, fetchImpl: okFetch }).run('https://boards.example.com/jobs/1', POSTING);
  check(hx.httpStatus === 200 && hx.page?.structured === true && hx.retryAfterSeconds === 7, 'http executor: status, extracted page, Retry-After', hx);
  const priv = await httpExecutor({ timeoutMs: 1000, fetchImpl: okFetch }).run('http://127.0.0.1/admin', POSTING);
  check(priv.failed === true && priv.page === null, 'http executor refuses private and loopback hosts');
  const gh = providerApiFor('https://boards.greenhouse.io/acme/jobs/123?gh_src=x');
  check(gh?.apiUrl === 'https://boards-api.greenhouse.io/v1/boards/acme/jobs/123' && providerApiFor('https://jobs.lever.co/acme/0b8c3e0a-6f0c-4d3a-9a5e-1d2f3a4b5c6d')?.apiUrl === 'https://api.lever.co/v0/postings/acme/0b8c3e0a-6f0c-4d3a-9a5e-1d2f3a4b5c6d' && providerApiFor('https://example.com/x') === null, 'provider executor: single-job API only where jobIdentity proves provider, board and id');
  const jsonFetch = (async () => new Response(JSON.stringify({ id: 123, title: 'Staff Data Engineer', company_name: 'Acme Industries', content: `&lt;p&gt;${'Build pipelines. '.repeat(30)}&lt;/p&gt;`, absolute_url: 'https://boards.greenhouse.io/acme/jobs/123' }), { status: 200 })) as unknown as typeof fetch;
  const gdep = deps([{ exec: providerExecutor({ timeoutMs: 1000, fetchImpl: jsonFetch }), calls: [] }, fake('http', [good()])]);
  const gout = await retrieveJobContent({ posting: { url: 'https://boards.greenhouse.io/acme/jobs/123?gh_src=x', title: 'Staff Data Engineer', company: 'acme' } }, gdep);
  check(gout.accepted && gout.stage === 'provider', 'a known provider API verifies through the guard at the first stage', gout);
  const fakeBrowser = browserExecutor({ stage: 'firefox', timeoutMs: 1000, hydrationWaitMs: 0, launcher: async () => ({ open: async () => ({ status: 200, finalUrl: PUBLIC, html }), close: async () => undefined }) });
  const bx = await fakeBrowser.run('https://boards.example.com/jobs/1', POSTING);
  check(bx.httpStatus === 200 && bx.page?.structured === true, 'browser executor: renders through the injected launcher and extracts the same fields', bx);
} catch (e) {
  fail(`unexpected exception: ${(e as Error).stack}`);
}
