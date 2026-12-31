// tests/retrieval-queue-onboarding-held.test.ts — Epic #608 (PO 2026-10-14): a posting held by onboarding belongs to the
// onboarding views, so the legacy retry tabs list and count nothing for it, while its retry row is kept untouched.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { registerRetry, resolveRetry } from '../src/retrieval-retry-store.ts';
import { getRetrievalQueueSummaryAsync, listRetrievalQueueAsync } from '../src/lib/read/retrieval-queue.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-queue-held-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
try {
    const path = join(dir, 'q.db');
    const db = new DbDriver(path);
    await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
    const ids: number[] = [];
    for (let i = 0; i < 2; i++) {
        const r = await enrichPosting(db, { origin: 'ats', url: `https://jobs.example.org/${i}`, provider: 'x', company: 'Acme', title: `Role ${i}`, snapshot: snap });
        await resolveRetry(db, r.postingId!);
        await registerRetry(db, { postingId: r.postingId!, provider: 'jobs.example.org', failureClass: 'rate_limited', now: new Date().toISOString() });
        ids.push(r.postingId!);
    }
    // RATE LIMIT = active throttling only (ADR-0082): an ordinary pending row carrying 429 evidence is not listed; a throttled one is.
    {
        const raw0 = new DbDriver(path);
        void raw0;
        check((await listRetrievalQueueAsync(raw0, 'rate_limited')).total === 0 && (await getRetrievalQueueSummaryAsync(raw0)).counters.rate_limited === 0, 'pending rows with historical rate-limit evidence are not RATE LIMIT');
        await raw0.close();
    }
    await db.exec("UPDATE retrieval_retries SET status = 'throttled'");
    const read = () => { const raw = new DbDriver(path); void raw; return raw; };
    let raw = read();
    check((await listRetrievalQueueAsync(raw, 'rate_limited')).total === 2 && (await getRetrievalQueueSummaryAsync(raw)).counters.rate_limited === 2, 'both postings are listed while eligible');
    await raw.close();
    await db.exec("UPDATE postings SET onboarding_hold = 'migration_control' WHERE id = ?", [ids[0]]);
    raw = read();
    const page = await listRetrievalQueueAsync(raw, 'rate_limited');
    const sum = await getRetrievalQueueSummaryAsync(raw);
    check(page.total === 1 && page.items[0].postingId === ids[1] && sum.counters.rate_limited === 1 && sum.due <= 1, 'a held posting is neither listed nor counted in the legacy views');
    await raw.close();
    check((await db.query('SELECT 1 FROM retrieval_retries WHERE posting_id = ?', [ids[0]])).length === 1, 'its retry row is kept (nothing deleted)');
    await db.close();
}
finally {
    rmSync(dir, { recursive: true, force: true });
}
