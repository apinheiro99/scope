// tests/retrieval-evidence.test.ts — Task #661: every ladder verdict carries rung + signal; 429/login/challenge are never expiry evidence.
import { pass, fail } from './helpers.mjs';
import { buildEvidence } from '../src/retrieval-evidence.ts';
import { retrieveJobContent, createHostPacer, type StageExecutor } from '../src/retrieval-ladder.ts';

const check = (ok: boolean, what: string, d?: unknown) => (ok ? pass(what) : fail(`${what}${d === undefined ? '' : ` - ${JSON.stringify(d)}`}`));

const e404 = buildEvidence({ stage: 'http', outcome: 'unavailable', reason: 'http_404_confirmed', httpStatus: 404 });
check(e404.rung === 'url' && e404.expiryEvidence, 'HTTP 404 is url-rung expiry evidence', e404);
const explicit = buildEvidence({ stage: 'firefox', outcome: 'listing_or_expired', reason: 'expired_text_explicit', httpStatus: 200 });
check(explicit.rung === 'rendered_dom' && explicit.expiryEvidence && !explicit.needsVision, 'JPMC explicit text from the rendered DOM is expiry evidence', explicit);
for (const [outcome, reason] of [['rate_limited', 'http_429'], ['blocked', 'login_wall'], ['blocked', 'challenge'], ['blocked', 'http_403']] as const)
  check(!buildEvidence({ stage: 'http', outcome, reason }).expiryEvidence, `${reason} is never expiry evidence`);
check(buildEvidence({ stage: 'webkit', outcome: 'unverifiable', reason: 'no_title_on_page' }).needsVision, 'an ambiguous rendered result may ask for vision (never auto-run)');
check(!buildEvidence({ stage: 'http', outcome: 'unverifiable', reason: 'no_title_on_page' }).needsVision, 'vision is only considered after the rendered DOM');

const stage = (s: 'http' | 'firefox', status: number, text: string): StageExecutor => ({ stage: s, applies: () => true,
  run: async (u) => ({ retrievalUrl: u, finalUrl: u, httpStatus: status, page: { structured: false, titles: ['Careers'], text, textLength: text.length, descriptionLength: 0, descriptionSource: 'body-text' } as never }) });
const out = await retrieveJobContent({ posting: { url: 'https://jpmc.fa.oraclecloud.com/job/1', title: 'Engineer', company: 'JPMorgan Chase' } },
  { executors: [stage('http', 200, 'Loading'), stage('firefox', 200, 'This job is no longer available')],
    policy: { minSpacingMs: () => 0, retryAfterCeilingSeconds: 0 }, pacer: createHostPacer(() => 0, async () => undefined), sleep: async () => undefined } as never);
check(out.reason === 'expired_text_explicit' && out.evidence?.rung === 'rendered_dom' && out.evidence.expiryEvidence, 'the ladder attaches the evidence record to its outcome', out.evidence);
