// tests/retrieval-provider-final-url.test.ts — Taiga SCOPE Task #605: a Greenhouse job published on the company's own site (same numeric id, other URL form)
// is the same job, not "another job id". Injected fetch, no network.
import { pass, fail } from './helpers.mjs';
import { providerExecutor } from '../src/retrieval-executors.ts';
import { verifyRetrievedContent } from '../src/posting-identity-guard.ts';

const check = (ok: boolean, what: string, extra?: unknown) => (ok ? pass(what) : fail(`${what} ${extra === undefined ? '' : JSON.stringify(extra)}`));

const URL_ = 'https://job-boards.greenhouse.io/ionq/jobs/6149300004';
const body = (over: Record<string, unknown> = {}) => JSON.stringify({ id: 6149300004, title: 'Senior Technical Program Manager', company_name: 'IonQ', content: `&lt;p&gt;${'Run complex programs. '.repeat(30)}&lt;/p&gt;`, absolute_url: 'https://ionq.com/job?gh_jid=6149300004', ...over });
const run = async (json: string, stored = 'Senior Technical Program Manager', url = URL_) => {
  const res = await providerExecutor({ timeoutMs: 1000, fetchImpl: (async () => new Response(json, { status: 200 })) as never }).run(url, { url, title: stored, company: 'ionq' } as never);
  return { res, guard: verifyRetrievedContent({ url, title: stored, company: 'ionq' }, res as never) };
};

try {
  const same = await run(body());
  check(same.res.finalUrl === URL_ && same.guard.outcome === 'verified', 'company-hosted URL form of the same Greenhouse id is verified', same.guard);

  const diffTitle = await run(body({ title: 'Staff Machine Learning Researcher' }));
  check(diffTitle.guard.outcome === 'mismatch' && diffTitle.guard.evidence.reasons[0] === 'title_contradicts', 'the same id with a materially different title stays a title mismatch', diffTitle.guard);

  const otherId = await run(body({ id: 6149300999, absolute_url: 'https://ionq.com/job?gh_jid=6149300999' }));
  check(otherId.res.finalUrl === 'https://ionq.com/job?gh_jid=6149300999' && otherId.guard.outcome === 'mismatch' && otherId.guard.evidence.reasons[0] === 'other_job_id', 'an answer carrying another job id is still other_job_id', otherId.guard);

  const noId = await run(body({ id: null }));
  check(noId.res.finalUrl === 'https://ionq.com/job?gh_jid=6149300004' && noId.guard.outcome === 'mismatch', 'an answer without its own id gets no benefit of the doubt', noId.guard);

  const hosted = await run(body({ absolute_url: 'https://job-boards.greenhouse.io/ionq/jobs/6149300004' }));
  check(hosted.res.finalUrl === URL_ && hosted.guard.outcome === 'verified', 'the board URL form is unchanged');
} catch (e) {
  fail(`unexpected exception: ${(e as Error).stack}`);
}
