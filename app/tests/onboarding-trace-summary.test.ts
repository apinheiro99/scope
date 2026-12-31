// tests/onboarding-trace-summary.test.ts — PO audit instrumentation: interval aggregates emitted by the pool while a pass runs,
// and the read-only summarizer that folds the trace into per-hour buckets. Real migrations, throw-away DB, no network.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { runPoolPass } from '../src/onboarding-pool.ts';
import { summarizeFile, daysBetween } from '../scripts/onboarding-summarize.ts';
import { setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-trace-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const T0 = '2026-10-15T12:00:00.000Z';
const at = (s: number) => new Date(Date.parse(T0) + s * 1000).toISOString();
try {
  console.log('\nthe pool emits interval and pass-end aggregates');
  const db = new DbDriver(join(dir, 't.db'));
  await setOnboardingWorkerMaxima(db, { execution: 2, discovery: 1, heavy: 1, retry: 1 }, T0);
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  const ids: number[] = [];
  for (let i = 0; i < 3; i++) {
    const id = (await enrichPosting(db, { origin: 'ats', url: `https://boards.greenhouse.io/acme/jobs/${i}`, provider: 'x', company: 'Acme', title: `R${i}`, snapshot: snap })).postingId!;
    await db.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 0 WHERE posting_id = ?', [at(-100 - i), at(-100 - i), 'boards.greenhouse.io', id]);
    ids.push(id);
  }
  const logged: { event: string; meta: Record<string, any> }[] = [];
  await runPoolPass({
    db, now: () => new Date(T0), log: (event: string, meta?: Record<string, unknown>) => { logged.push({ event, meta: (meta ?? {}) as Record<string, any> }); },
    execute: async (r: { postingIds: number[] }) => {
      await new Promise((ok) => setTimeout(ok, 700));
      await db.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds);
      return { attempted: r.postingIds.length, verified: r.postingIds.length };
    },
  } as never, { workerPrefix: 'agg', summaryIntervalMs: 300 });
  const sums = logged.filter((l) => l.event === 'trace.interval.summary');
  check(sums.length >= 2 && sums.some((s) => s.meta.kind === 'interval') && sums[sums.length - 1].meta.kind === 'pass_end',
    'summaries are emitted while the pass runs (interval) and once at its end (pass_end)');
  const last = sums[sums.length - 1].meta;
  check(typeof last.occupancy.utilisation === 'number' && last.capacity === 5 && last.gauges && 'executionDemand' in last.gauges, 'a summary carries aggregate specialized capacity and queue gauges');
  const totalExec = sums.reduce((n, s) => n + (s.meta.dispositions.executed ?? 0), 0);
  check(totalExec === 3, 'dispositions across the summaries add up to every item served (counters reset after each emission)');
  check(sums.every((s) => new Set(logged.filter((l) => l.event.startsWith('trace.')).map((l) => l.meta.passId)).has(s.meta.passId)), 'summaries are correlated by the pass id');
  check(!/https?:\/\/|password|token|secret/i.test(JSON.stringify(sums)), 'summaries hold counts, ids and reasons only');
  await db.close();

  console.log('\nthe summarizer folds the trace into per-hour buckets (read-only)');
  const f = join(dir, 'onboarding-trace-2026-10-15.jsonl');
  const L = (ts: string, event: string, metadata: Record<string, unknown>) => JSON.stringify({ ts, event, metadata });
  writeFileSync(f, [
    L('2026-10-15T06:04:14.066-04:00', 'trace.pass.start', { queued: { executionPostings: 118 }, executionZeroReason: null }),
    L('2026-10-15T06:10:00.000-04:00', 'trace.item.dequeued', { group: 'execution', maintenance: false }),
    L('2026-10-15T06:10:01.000-04:00', 'trace.item.result', { disposition: 'executed', postingIds: [1, 2] }),
    L('2026-10-15T06:10:02.000-04:00', 'trace.item.result', { disposition: 'yielded_waiting', detail: 'paced:7', postingIds: [7] }),
    L('2026-10-15T07:00:00.000-04:00', 'trace.interval.summary', { occupancy: { idleSeconds: { queue_empty_work_in_flight: 90 }, busySeconds: { discovery: 300 }, utilisation: 0.5 }, gauges: { executionDemand: 40 } }),
    JSON.stringify({ ts: '2026-10-15T08:39:54.356-04:00', event: 'log.truncated', metadata: {} }),
    'not json',
  ].join('\n') + '\n');
  const buckets = new Map<string, any>();
  const gaps = { truncated: 0, lines: 0, trace: 0 };
  await summarizeFile(f, buckets, gaps);
  const h06 = buckets.get('2026-10-15T06');
  check(h06 && h06.executed_postings === 2 && h06.paced_yields === 1 && h06.dequeued.execution === 1 && h06.max_queue_execution === 118, 'results, paced yields and queue size land in their local hour');
  const h07 = buckets.get('2026-10-15T07');
  check(h07 && h07.idle_seconds_by_reason.queue_empty_work_in_flight === 90 && h07.busy_seconds.discovery === 300 && h07.max_execution_demand === 40, 'interval summaries feed idle-by-reason, busy seconds and demand');
  check(gaps.truncated === 1 && gaps.lines === 7, 'a truncation marker is counted so a blind period is never mistaken for quiet');
  check(daysBetween('2026-10-14', '2026-10-16').join() === '2026-10-14,2026-10-15,2026-10-16', 'a date range expands to every day');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
