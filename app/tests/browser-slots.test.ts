// The host ceiling for retrieval browsers: never more than the slots, FIFO, and a failure gives its slot back. No real browser.
import { pass, fail } from './helpers.mjs';
import { BrowserSlots, browserSlotsFor } from '../src/browser-slots.ts';
import { browserExecutor } from '../src/retrieval-executors.ts';

const check = (ok: boolean, what: string, extra?: unknown) => (ok ? pass(what) : fail(`${what} ${extra === undefined ? '' : JSON.stringify(extra)}`));

check(browserSlotsFor(8) === 2 && browserSlotsFor(16) === 4 && browserSlotsFor(1) === 1, 'the ceiling follows the host cores and is never zero');

let open = 0, peak = 0;
const order: string[] = [];
const exec = browserExecutor({
  stage: 'firefox', timeoutMs: 1000, hydrationWaitMs: 0, slots: new BrowserSlots(2),
  launcher: async () => {
    peak = Math.max(peak, ++open);
    return {
      open: async (url: string) => {
        order.push(url.slice(-1));
        await new Promise((r) => setTimeout(r, 5));
        if (url.endsWith('2')) throw new Error('crashed');
        return { status: 200, finalUrl: url, html: '<h1>Job</h1>' };
      },
      close: async () => { open--; },
    };
  },
});
const results = await Promise.all([1, 2, 3, 4, 5].map((n) => exec.run(`https://example.com/${n}`, {} as never)));
check(peak === 2 && open === 0, 'at most two browsers are open at once and all are closed', { peak, open });
check(order.join('') === '12345', 'waiting pages are served in order', order);
check(results[1].failed === true && results.filter((r) => r.httpStatus === 200).length === 4, 'a crashed browser gives its slot back', results.map((r) => r.httpStatus));
