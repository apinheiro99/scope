// tests/retrieval-ashby-provider.test.ts — Taiga SCOPE Task #604: the first-party Ashby rung of the provider stage.
// The public board API lists every job of the board; the requested job is selected by its own uuid. Injected fetch, no network.
import { pass, fail } from './helpers.mjs';
import { providerApiFor, providerExecutor } from '../src/retrieval-executors.ts';

const check = (ok: boolean, what: string, extra?: unknown) => (ok ? pass(what) : fail(`${what} ${extra === undefined ? '' : JSON.stringify(extra)}`));

const UUID = '240d459b-696d-43eb-8497-fab3e56ecd9b';
const OTHER = '11111111-2222-4333-8444-555555555555';
const URL_ = `https://jobs.ashbyhq.com/openai/${UUID}`;
const job = (id: string, title: string, extra: Record<string, unknown> = {}) => ({ id, title, isListed: true, jobUrl: `https://jobs.ashbyhq.com/openai/${id}`, descriptionPlain: `${title} plain description. `.repeat(10), descriptionHtml: `<p>${title} html</p>`, ...extra });
const board = (jobs: unknown[]) => JSON.stringify({ apiVersion: '1', jobs });
const run = (fetchImpl: typeof fetch, url = URL_) => providerExecutor({ timeoutMs: 1000, fetchImpl }).run(url, { url, title: 'Research Engineer', company: 'openai' } as never);
const reply = (body: string, status = 200, headers: Record<string, string> = {}) => (async () => new Response(body, { status, headers })) as unknown as typeof fetch;

try {
  const api = providerApiFor(URL_);
  check(api?.apiUrl === 'https://api.ashbyhq.com/posting-api/job-board/openai', 'canonical Ashby URL maps to the public board API', api?.apiUrl);
  check(providerApiFor(`${URL_}/application`)?.apiUrl === api?.apiUrl, 'the /application variant maps to the same board API');
  check(providerApiFor('https://jobs.ashbyhq.com/openai') === null, 'a board listing without a job uuid has no provider rung');

  const ok = await run(reply(board([job(OTHER, 'Designer'), job(UUID, 'Research Engineer')])));
  check(ok.httpStatus === 200 && ok.page?.titles[0] === 'Research Engineer' && ok.page.identifier === UUID && ok.page.canonical === URL_ && ok.page.structured === true, 'the job is selected by its own uuid from a multi-job board', ok);
  check(ok.page?.description?.startsWith('Research Engineer plain description.') === true && ok.finalUrl === URL_, 'descriptionPlain is the description and the job URL is the final URL', ok.page?.description?.slice(0, 60));

  const html = await run(reply(board([job(UUID, 'Research Engineer', { descriptionPlain: '', descriptionHtml: '<p>Build <b>things</b>.</p>' })])));
  check(html.page?.description?.includes('Build') === true && !html.page.description.includes('<'), 'descriptionHtml is converted to structured text only when the plain text is empty', html.page?.description);

  const absent = await run(reply(board([job(OTHER, 'Research Engineer')])));
  check(absent.httpStatus === 404 && absent.page === null, 'a healthy board without the requested uuid never verifies another job (same title included)', absent);
  const unlisted = await run(reply(board([job(UUID, 'Research Engineer', { isListed: false })])));
  check(unlisted.httpStatus === 404 && unlisted.page === null, 'an unlisted job is treated as gone', unlisted);

  const limited = await run(reply('{}', 429, { 'retry-after': '42' }));
  check(limited.httpStatus === 429 && limited.page === null && limited.retryAfterSeconds === 42, 'HTTP 429 keeps Retry-After and yields no page', limited);
  const missingBoard = await run(reply('{}', 404));
  check(missingBoard.httpStatus === 404 && missingBoard.page === null, 'a missing board is a 404 with no page', missingBoard);
  const serverErr = await run(reply('boom', 503));
  check(serverErr.httpStatus === 503 && serverErr.page === null, 'a 5xx is reported with its status and no page', serverErr);
  const malformed = await run(reply('{"nope":1}'));
  check(malformed.failed === true && malformed.page === null, 'a payload without a jobs list is a failure, not a verification', malformed);
  const notJson = await run(reply('<html>not json</html>'));
  check(notJson.failed === true && notJson.page === null, 'a non-JSON answer is a failure', notJson);
  const net = await run((async () => { throw new Error('down'); }) as unknown as typeof fetch);
  check(net.failed === true && net.page === null, 'a network error is a failure', net);
} catch (e) {
  fail(`unexpected exception: ${(e as Error).stack}`);
}
