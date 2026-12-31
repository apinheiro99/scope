// tests/expired-certainty-send-to-onboarding.test.ts — Epic #608 (PO + GPT 2026-10-14): expired certainty (read-only) and the
// governed "Send to onboarding" action for a reviewed Expired row.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { registerRetry } from '../src/retrieval-retry-store.ts';
import { expiredCertainty } from '../src/expired-certainty.ts';
import { sendToOnboarding, routeLowCertaintyExpired } from '../src/retrieval-send-to-onboarding.ts';
import { listRetrievalQueueAsync } from '../src/lib/read/retrieval-queue.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const c = (httpStatus: number | null, reason: string | null, attemptCount: number, failureClass: string | null = null) => expiredCertainty({ httpStatus, reason, failureClass, attemptCount });
console.log('\ncertainty policy');
check(c(404, null, 1).certainty === 100 && c(410, 'http_410', 1).certainty === 100, 'HTTP 404/410 is 100 with one read');
check(c(200, 'expired_text_explicit', 1).certainty === 100 && c(200, 'expired_text_explicit', 1).basis === 'expired_explicit' && c(429, 'expired_text_explicit', 1).certainty === 0 && c(200, 'login_wall', 1).certainty === 0, 'explicit provider text (JPMC "This job is no longer available") is 100; 429/login never count');
check(c(200, 'expired_text', 1).certainty === 60 && c(200, 'expired_text', 2).certainty === 80 && c(200, 'expired_text', 3).certainty === 95 && c(200, 'expired_text', 9).certainty === 95, 'expired text: 1x=60, 2x=80, 3x+=95');
check(c(429, 'http_429', 5).certainty === 0 && c(200, 'bot_wall', 3).certainty === 0 && c(null, 'login_required', 3).certainty === 0 && c(403, 'forbidden', 2).certainty === 0, '429, bot wall, login and 403 never count as an expiry signal');
console.log('\nsend to onboarding');
const dir = mkdtempSync(join(tmpdir(), 'scope-send-onb-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
try {
    const path = join(dir, 's.db');
    const db = new DbDriver(path);
    await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
    const mk = async (n: number, status: string) => {
        const r = await enrichPosting(db, { origin: 'ats', url: `https://jobs.example.org/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap });
        await registerRetry(db, { postingId: r.postingId!, provider: 'jobs.example.org', failureClass: 'not_fetched', now: new Date().toISOString() });
        await db.exec("UPDATE retrieval_retries SET status = ?, next_retry_at = NULL, reason = 'expired_text', http_status = 200, attempt_count = 2, recheck_count = 2 WHERE posting_id = ?", [status, r.postingId]);
        if (status === 'expired')
            await db.exec("UPDATE postings SET queue_state = 'expired' WHERE id = ?", [r.postingId]);
        return r.postingId!;
    };
    const gone = await mk(1, 'expired');
    const alive = await mk(2, 'expired');
    const other = await mk(3, 'unverifiable');
    await db.exec("UPDATE retrieval_retries SET evidence = ? WHERE posting_id = ?", [JSON.stringify({ ladder: { rung: 'structured', stage: 'http', signal: 'expired_text_explicit', outcome: 'listing_or_expired', expiryEvidence: true, needsVision: false } }), gone]);
    let raw = new DbDriver(path);
    void raw;
    const expiredPage = await listRetrievalQueueAsync(raw, 'expired');
    const item = expiredPage.items.find((i) => i.postingId === gone)!;
    check(item.certainty === 80 && item.certaintyBasis === 'expired_text', 'the Expired view exposes certainty and basis per row');
    check(item.evidence?.rung === 'structured' && item.evidence.signal === 'expired_text_explicit' && item.evidence.expiryEvidence === true
        && expiredPage.items.find((i) => i.postingId === alive)!.evidence === null, 'the Expired view cites the ladder evidence (rung, signal) and is null for rows without it');
    const unverifiablePage = await listRetrievalQueueAsync(raw, 'unverifiable');
    check(unverifiablePage.items[0].certainty === null, 'other views carry no certainty');
    await raw.close();
    const out = await sendToOnboarding(db, [alive, other, 99999]);
    check(out.sent.length === 1 && out.sent[0] === alive && out.refused.length === 2, 'only the Expired row is sent; others are refused');
    const row = (await db.query<{
        queue_state: string;
        onboarding_hold: string | null;
    }>('SELECT queue_state, onboarding_hold FROM postings WHERE id = ?', [alive]))[0];
    check(row.queue_state === 'pending' && row.onboarding_hold === 'expired_misjudged', 'it returns to pending, held for onboarding');
    check((await db.query('SELECT 1 FROM retrieval_retries WHERE posting_id = ?', [alive])).length === 0 && (await db.query('SELECT 1 FROM postings WHERE id = ?', [gone])).length === 1, 'its retry row is resolved and nothing is deleted');
    console.log('\nroute low-certainty expired');
    const low = await mk(4, 'expired');
    await db.exec("UPDATE retrieval_retries SET recheck_count = 0, attempt_count = 1 WHERE posting_id = ?", [low]);
    const proven = await mk(5, 'expired');
    await db.exec("UPDATE retrieval_retries SET http_status = 404, reason = 'http_404_confirmed' WHERE posting_id = ?", [proven]);
    const dry = await routeLowCertaintyExpired(db, { dryRun: true });
    check(dry.routed.length === 2 && dry.routed.includes(low) && !dry.routed.includes(proven) && (await db.query("SELECT 1 FROM postings WHERE queue_state='expired'")).length >= 3, 'dry run lists low-certainty rows (60/80), not the proven 404, and changes nothing');
    const real = await routeLowCertaintyExpired(db);
    const lr = (await db.query<{
        queue_state: string;
        onboarding_hold: string | null;
    }>('SELECT queue_state, onboarding_hold FROM postings WHERE id = ?', [low]))[0];
    const pr = (await db.query<{
        queue_state: string;
    }>('SELECT queue_state FROM postings WHERE id = ?', [proven]))[0];
    check(real.routed.length === 2 && lr.queue_state === 'pending' && lr.onboarding_hold === 'expired_low_certainty' && pr.queue_state === 'expired'
        && (await db.query("SELECT 1 FROM retrieval_retries WHERE posting_id = ? AND status = 'pending'", [low])).length === 1, 'low-certainty goes to held with a pending retry row (evidence kept); proven 404 stays terminal');
    await db.close();
}
finally {
    rmSync(dir, { recursive: true, force: true });
}
