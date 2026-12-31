// tests/gmail/gmail-listing-bounds.test.ts — Taiga SCOPE Story #273 (Issues #183, #181; Epic #40).
// The Gmail listing is bounded by NEW messages (not by ids that were already processed) and says when it stopped
// early; a label-listing failure is retried and then fails the run with a classified provider error instead of
// silently narrowing the query. Gmail is a stub: no network, no operational DB.
import { pass, fail } from '../helpers.mjs';
import { listMessagesToProcess, resolveLabelIds, MAX_LIST_PAGES } from '../../src/gmail-intake.ts';
import { GmailRunError } from '../../src/gmail-failure.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));

/** A Gmail stub serving `ids` newest-first in pages of 500, like users.messages.list. */
function listingStub(ids: string[], infinite = false) {
  let calls = 0;
  return {
    calls: () => calls,
    users: { messages: { list: async ({ pageToken }: { pageToken?: string }) => {
      calls++;
      const start = pageToken ? Number(pageToken) : 0;
      const slice = infinite ? ids.slice(0, 500) : ids.slice(start, start + 500);
      const next = infinite || start + 500 < ids.length ? String(start + 500) : undefined;
      return { data: { messages: slice.map((id) => ({ id })), resultSizeEstimate: ids.length, ...(next ? { nextPageToken: next } : {}) } };
    } } },
  };
}
const range = (prefix: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `${prefix}${from + i}`);

console.log('\nListing bounds (Story #273)');

// 450 already-processed newest messages, then 250 older unprocessed ones; cap 100 new.
const ids = [...range('p', 0, 450), ...range('n', 0, 250)];
const seen = new Set(range('p', 0, 450));
const capped = await listMessagesToProcess(listingStub(ids), 'q', seen, 100);
check(capped.toProcess === 100 && capped.alreadyProcessed === 450 && capped.truncated, 'cap counts NEW messages: 450 processed are skipped and 100 new ones are returned', { toProcess: capped.toProcess, alreadyProcessed: capped.alreadyProcessed, truncated: capped.truncated });
check(capped.messages.filter((m) => !seen.has(m.id)).length === 100 && capped.messages.at(-1)!.id === 'n99', 'the new ones are the NEWEST 100 unprocessed (n0..n99)');
// what the old loop did with the same data: it stopped at 100 ids, all processed
check(ids.slice(0, 100).every((id) => seen.has(id)), 'the old cap on ids would have returned 100 already-processed messages and reached none of the 250 new ones');

const all = await listMessagesToProcess(listingStub(ids), 'q', seen, 300);
check(all.toProcess === 250 && !all.truncated && all.matched === 700, 'under the cap everything is reached and not reported as truncated', all);
const none = await listMessagesToProcess(listingStub(range('p', 0, 20)), 'q', new Set(range('p', 0, 20)), 5);
check(none.toProcess === 0 && none.alreadyProcessed === 20 && !none.truncated, 'a fully processed window is not "truncated"');
const stubInf = listingStub(range('p', 0, 500), true);
const bounded = await listMessagesToProcess(stubInf, 'q', new Set(range('p', 0, 500)), 10);
check(bounded.truncated && stubInf.calls() === MAX_LIST_PAGES, `a runaway listing stops at ${MAX_LIST_PAGES} pages and says so`, stubInf.calls());

// labels: retry, then a classified failure
let labelCalls = 0;
const flaky = (failures: number) => ({ users: { labels: { list: async () => { labelCalls++; if (labelCalls <= failures) throw new Error('The operation was aborted.'); return { data: { labels: [{ name: 'Jobs' }, { name: 'Jobs/Alerts' }, { name: 'Other' }] } }; } } } });
const once = await resolveLabelIds(flaky(1), ['Jobs'], { delayMs: 0 });
check(once.join() === 'Jobs,Jobs/Alerts' && labelCalls === 2, 'one transient labels.list failure is retried and the real labels are used', { once, labelCalls });
labelCalls = 0;
let err: unknown;
try { await resolveLabelIds(flaky(5), ['Jobs'], { delayMs: 0 }); } catch (e) { err = e; }
check(err instanceof GmailRunError && /labels\.list/.test((err as GmailRunError).message) && labelCalls === 2, 'a persistent labels.list failure fails the run with a classified GmailRunError (after 2 attempts)', err instanceof GmailRunError ? { class: (err as any).failureClass ?? (err as any).class, msg: err.message } : String(err));
