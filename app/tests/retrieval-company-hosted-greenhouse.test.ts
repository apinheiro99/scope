// A company career page with `?gh_jid=<id>` is a Greenhouse job: the public board API answers for it. Injected fetch, no network.
import { pass, fail } from './helpers.mjs';
import { providerExecutor } from '../src/retrieval-executors.ts';
import { runRecipe } from '../src/recipe-engine.ts';
import { structuredDataStrategy } from '../src/lane-strategy-submission.ts';

const check = (ok: boolean, what: string, extra?: unknown) => (ok ? pass(what) : fail(`${what} ${extra === undefined ? '' : JSON.stringify(extra)}`));

const url = 'https://www.coinbase.com/careers/positions/814?gh_jid=814';
const posting = { url, title: 'Backend Engineer', company: 'coinbase' };
const job = { id: 814, title: 'Backend Engineer', company_name: 'Coinbase', content: '&lt;p&gt;Real job.&lt;/p&gt;', absolute_url: url };

/** Fake board API: `jobs` is the board list; the single-job endpoint answers 200 only with `single`. */
const read = (jobs: { id: number; absolute_url: string }[] | null, single: unknown = null, listStatus = 200) => providerExecutor({
  timeoutMs: 1000,
  fetchImpl: (async (u: string) => /\/jobs\/\d+$/.test(u)
    ? new Response(JSON.stringify(single ?? {}), { status: single ? 200 : 404 })
    : new Response(JSON.stringify({ jobs: jobs ?? [] }), { status: jobs ? listStatus : 404 })) as never,
}).run(url, posting as never);

const gone = await read([{ id: 900, absolute_url: 'https://coinbase.com/careers/positions/900?gh_jid=900' }]);
check(gone.httpStatus === 404 && !gone.failed && gone.page === null, 'a job missing from the board that publishes on this host is gone (404)', gone);

const otherBoard = await read([{ id: 900, absolute_url: 'https://job-boards.greenhouse.io/coinbase/jobs/900' }]);
check(otherBoard.failed === true && otherBoard.httpStatus === null, 'a board that does not publish on this host proves nothing', otherBoard);

const stillListed = await read([{ id: 814, absolute_url: url }]);
check(stillListed.failed === true && stillListed.httpStatus === null, 'a job the board still lists is never gone', stillListed);

const noBoard = await read(null);
check(noBoard.failed === true && noBoard.httpStatus === null, 'an unknown board is inconclusive', noBoard);

const listDown = await read([], null, 503);
check(listDown.failed === true && listDown.httpStatus === null, 'an unavailable board list is inconclusive', listDown);

const live = await read([], job);
const reading = runRecipe(structuredDataStrategy('coinbase.com'), { id: 1, version: 1 } as never, { text: live.page?.text ?? '', json: live.page?.jobPosting });
check(reading.ok && reading.missing.length === 0, 'an API answer proves the structured-data Strategy of its lane', reading);
