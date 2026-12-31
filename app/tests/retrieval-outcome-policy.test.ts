// tests/retrieval-outcome-policy.test.ts — Taiga SCOPE Story #495 / Task #498 (Issue #494, ADR-0062 decision 7): the
// expired_action / mismatch_action policies and the guarded delete. Throw-away databases only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { getRetry, recordAttempt, registerRetry } from '../src/retrieval-retry-store.ts';
import { applyOutcomePolicy, deletePostingGuarded, sweepOutcomePolicies } from '../src/retrieval-outcome-policy.ts';
import { recordLivenessEvent } from '../src/liveness-store.ts';
import { SCORABLE_SQL } from '../src/resume-match/match-store.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-retrieval-policy-'));
const snapshot = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: '{}', captureStatus: 'success' as const };
const NOW = '2026-10-13T12:00:00.000Z';
const KEEP = { mismatchAction: 'keep' } as const;
const DELETE = { mismatchAction: 'delete' } as const;
const strong = { wantedKey: 'k', foundKey: 'o', idProof: false, titleState: 'mismatch', titleScore: 0.1, companyMatch: null, descriptionLength: 0, structured: true, reasons: ['title_contradicts'] };
try {
    const db = new DbDriver(join(dir, 'p.db'));
    // Story #611: this suite is not about trust; the entry gate has its own suite (onboarding-entry-gate).
    await db.query("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
    let n = 100;
    // Posting Enrichment registers a new posting at the door (Story #451); this suite registers its own records.
    const add = async () => {
        const id = (await enrichPosting(db, { origin: 'ats', url: `https://boards.example.com/acme/${n++}`, provider: 'greenhouse-api', company: 'Acme', title: `Engineer ${n}`, snapshot, description: 'text' } as never)).postingId!;
        await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [id]);
        return id;
    };
    const settle = async (postingId: number, status: 'expired' | 'mismatch' | 'unverifiable' | 'pending', over: {
        failureClass?: string;
        reason?: string;
        evidence?: unknown;
        exhausted?: boolean;
    } = {}) => {
        await registerRetry(db, { postingId, provider: 'linkedin.com', failureClass: 'rate_limited', now: NOW });
        await recordAttempt(db, postingId, {
            status, failureClass: over.failureClass ?? (status === 'expired' ? 'listing_or_expired' : status === 'mismatch' ? 'mismatch' : 'unverifiable'),
            reason: over.reason ?? (status === 'expired' ? 'expired_redirect' : status === 'mismatch' ? 'title_contradicts' : 'description_too_short'),
            evidence: over.evidence ?? (status === 'mismatch' ? strong : undefined), retryExhausted: over.exhausted, nextRetryAt: status === 'pending' ? NOW : null, now: NOW,
        });
        return (await getRetry(db, postingId))!;
    };
    const exists = async (id: number) => (await db.query('SELECT 1 FROM postings WHERE id = ?', [id])).length === 1;
    const counts = async () => ({
        apps: (await db.query<{
            n: number;
        }>('SELECT COUNT(*) AS n FROM applications'))[0].n,
        events: (await db.query<{
            n: number;
        }>('SELECT COUNT(*) AS n FROM status_events'))[0].n,
    });
    console.log('\nexpired settlement is non-destructive; governed auto-delete owns hard deletion');
    const e1 = await add();
    await recordLivenessEvent(db, { postingId: e1, result: 'uncertain' });
    const r1 = await settle(e1, 'expired');
    const dry = await applyOutcomePolicy(db, r1, DELETE, { dryRun: true });
    check(dry.action === 'kept' && dry.reason === 'governed_auto_delete' && (await exists(e1)), 'a dry settlement never hard-deletes a proven expiry');
    const kept = await applyOutcomePolicy(db, r1, DELETE);
    const e1state = (await db.query<{ queue_state: string }>('SELECT queue_state FROM postings WHERE id = ?', [e1]))[0]?.queue_state;
    check(kept.action === 'kept' && kept.reason === 'governed_auto_delete' && (await exists(e1)) && e1state === 'expired', 'settlement marks the posting expired; grace+tombstone cleanup owns later deletion');
    check((await db.query("SELECT conname FROM pg_constraint WHERE contype = 'f' AND connamespace = current_schema()::regnamespace AND NOT convalidated")).length === 0, 'the foreign-key check is clean after settlement');
    console.log('\nexpired_action = keep');
    const e2 = await add();
    const k = await applyOutcomePolicy(db, await settle(e2, 'expired'), KEEP);
    const q = await db.query<{
        queue_state: string;
    }>('SELECT queue_state FROM postings WHERE id = ?', [e2]);
    const l = await db.query<{
        result: string;
        code: string;
    }>('SELECT result, code FROM job_liveness WHERE posting_id = ?', [e2]);
    check(k.action === 'kept' && (await exists(e2)) && q[0].queue_state === 'expired' && l[0].result === 'expired' && l[0].code === 'retrieval_expired', 'keep leaves the posting identifiable as expired (queue_state and job_liveness)');
    check((await getRetry(db, e2))!.status === 'expired', 'and it stays in the expired view');
    console.log('\nProtected history stays intact while expired settlement remains non-destructive');
    const e3 = await add();
    await db.exec("INSERT INTO applications (id, pos, date, company, role, status, posting_id) VALUES (900, 1, '2026-10-01', 'Acme', 'Eng', 'Applied', ?)", [e3]);
    await db.exec("INSERT INTO status_events (app_id, status, date) VALUES (900, 'Applied', '2026-10-01')");
    const before = await counts();
    const rf = await applyOutcomePolicy(db, await settle(e3, 'expired'), DELETE);
    check(rf.action === 'kept' && rf.reason === 'governed_auto_delete' && (await exists(e3)), 'settlement never deletes an expired posting, protected or otherwise');
    const afterC = await counts();
    check(before.apps === afterC.apps && before.events === afterC.events, 'applications and status_events are untouched');
    check((await db.query<{
        queue_state: string;
    }>('SELECT queue_state FROM postings WHERE id = ?', [e3]))[0].queue_state === 'expired', 'the posting stays identifiable as expired for governed cleanup');
    const conflictA = await add();
    const conflictB = await add();
    const [lo, hi] = conflictA < conflictB ? [conflictA, conflictB] : [conflictB, conflictA];
    await db.exec("INSERT INTO posting_identity_conflicts (posting_low, posting_high, provider, identity_key, reason, evidence, detected_at) VALUES (?, ?, 'p', 'k', 'r', '{}', ?)", [lo, hi, NOW]);
    check((await deletePostingGuarded(db, conflictA)).refused === 'protected_identity_conflict', 'a posting named by an identity conflict is protected too');
    console.log('\nOnly proven expiry and strong mismatch');
    const u1 = await add();
    const noProof = await applyOutcomePolicy(db, await settle(u1, 'expired', { reason: 'no_job_page' }), DELETE);
    check(noProof.action === 'untouched' && (await exists(u1)), 'a listing without provider proof is not expiry');
    const u2 = await add();
    const rl = await applyOutcomePolicy(db, await settle(u2, 'pending', { failureClass: 'rate_limited', reason: 'http_429' }), DELETE);
    const u3 = await add();
    const un = await applyOutcomePolicy(db, await settle(u3, 'unverifiable', { exhausted: true }), DELETE);
    check(rl.action === 'untouched' && un.action === 'untouched' && (await exists(u2)) && (await exists(u3)), '429 and unverifiable (exhausted included) are never deleted');
    const m1 = await add();
    const weak = await applyOutcomePolicy(db, await settle(m1, 'mismatch', { evidence: { ...strong, structured: false } }), DELETE);
    check(weak.action === 'untouched' && (await exists(m1)), 'a mismatch without a structured page is not strong evidence');
    console.log('\nmismatch_action');
    const m2 = await add();
    const mk = await applyOutcomePolicy(db, await settle(m2, 'mismatch'), { mismatchAction: 'keep' });
    check(mk.action === 'kept' && (await exists(m2)), 'the default keeps a strong mismatch');
    const pool = await db.query<{
        posting_id: number;
    }>(`SELECT p.id AS posting_id ${SCORABLE_SQL}`);
    check(!pool.some((r) => r.posting_id === m2) && !pool.some((r) => r.posting_id === e2), 'a kept mismatch and a kept expired posting are both outside ranking (SCORABLE_SQL uses the canonical ELIGIBLE_SQL: expired liveness is excluded)');
    const md = await applyOutcomePolicy(db, (await getRetry(db, m2))!, { mismatchAction: 'delete' });
    check(md.action === 'deleted' && !(await exists(m2)), 'flipping the configuration changes the behavior without code');
    console.log('\nSweep');
    const s1 = await add();
    await settle(s1, 'expired');
    const sweepDry = await sweepOutcomePolicies(db, DELETE, { dryRun: true });
    check(sweepDry.dryRun && sweepDry.deleted === 0 && (await exists(s1)), 'a dry-run sweep never proposes direct deletion of expired postings');
    const sweep = await sweepOutcomePolicies(db, DELETE);
    const s1state = (await db.query<{ queue_state: string }>('SELECT queue_state FROM postings WHERE id = ?', [s1]))[0]?.queue_state;
    check((await exists(s1)) && s1state === 'expired', 'the policy sweep leaves expired postings for governed grace+tombstone cleanup');
    check((await db.query("SELECT conname FROM pg_constraint WHERE contype = 'f' AND connamespace = current_schema()::regnamespace AND NOT convalidated")).length === 0 && (await counts()).apps === before.apps, 'integrity holds at the end');
    await db.close();
}
finally {
    rmSync(dir, { recursive: true, force: true });
}
