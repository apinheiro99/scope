// tests/onboarding-entry-gate.test.ts — Taiga SCOPE Story #611 / Tasks #635, #636, #654 (Epic #608): the ONE entry gate.
// Every origin creates a posting through Posting Enrichment. Unknown providers are held; versioned single-job Adapters are executable
// knowledge and bypass provider_pending. A merge or duplicate never changes an existing hold; only verified retrieval releases unknown work.
// Proving cases: #605 (guard mismatch must never become eligible) and #5191 (email title vs verified page title).
// Throw-away databases only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { listQueued } from '../src/posting-queue-store.ts';
import { countByHold, onboardingScopeOf, decideEntryHold } from '../src/onboarding-eligibility-store.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { SCORABLE_SQL } from '../src/resume-match/match-store.ts';
import { listPostingsAsync } from '../src/lib/read/postings.ts';
import { getRetry } from '../src/retrieval-retry-store.ts';
import { runRetryCycle, type RetryWorkerDeps } from '../src/retrieval-retry-worker.ts';
import { registerUnverifiedPostings } from '../src/retrieval-intake.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';
import { loadFootprints } from '../src/posting-consolidation-store.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-entry-gate-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const NOW = Date.parse('2026-10-14T12:00:00.000Z');
try {
    const path = join(dir, 'g.db');
    const db = new DbDriver(path);
    const holdOf = async (id: number) => (await db.query<{
        h: string | null;
    }>('SELECT onboarding_hold AS h FROM postings WHERE id = ?', [id]))[0].h;
    console.log('\nscope of a URL');
    check(JSON.stringify(onboardingScopeOf('https://boards.greenhouse.io/Acme/jobs/1')) === JSON.stringify({ provider: 'greenhouse-api', board: 'acme' }), 'a Greenhouse URL is provider greenhouse-api and board = first path segment');
    check(onboardingScopeOf('https://www.linkedin.com/jobs/view/9').provider === 'linkedin.com' && onboardingScopeOf('nope').provider === 'unknown', 'any other host is its own provider; garbage is unknown');
    console.log('\nthe one gate, every origin');
    const gmail = await enrichPosting(db, { origin: 'email', url: 'https://www.jobleads.com/jobs/1', provider: 'gmail:alerts@jobleads.com', company: 'Acme', title: 'Manager, New York, NY', snapshot: snap });
    const ats = await enrichPosting(db, { origin: 'ats', url: 'https://boards.greenhouse.io/acme/jobs/2', provider: 'greenhouse-api', company: 'Acme', title: 'Backend Engineer', snapshot: snap });
    const manual = await enrichPosting(db, { origin: 'ats', url: 'https://jobs.example.org/3', provider: 'manual', company: 'Acme', title: 'SRE', snapshot: snap });
    check((await holdOf(gmail.postingId!)) === 'provider_pending' && (await holdOf(ats.postingId!)) === null && (await holdOf(manual.postingId!)) === 'provider_pending', 'unknown Gmail/manual work is held while a compiled Greenhouse Adapter is eligible immediately through the same gate');
    check(gmail.outcome === 'created' && ats.outcome === 'created', 'the gate does not change what is created: one canonical posting per opportunity');
    console.log('\ntrust decides, board overrides provider');
    await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded');
    await setOnboardingState(db, { provider: 'greenhouse-api', board: 'deadco' }, 'blocked', { reason: 'board_unreachable' });
    const ok = await enrichPosting(db, { origin: 'ats', url: 'https://boards.greenhouse.io/other/jobs/4', provider: 'greenhouse-api', company: 'Other', title: 'Data Engineer', snapshot: snap });
    const dead = await enrichPosting(db, { origin: 'ats', url: 'https://boards.greenhouse.io/deadco/jobs/5', provider: 'greenhouse-api', company: 'DeadCo', title: 'Data Engineer', snapshot: snap });
    check((await holdOf(ok.postingId!)) === null, 'an onboarded provider: the new posting is eligible at once');
    check((await holdOf(dead.postingId!)) === 'board_blocked', 'a blocked board under an onboarded provider is held with the board as the reason');
    await setOnboardingState(db, { provider: 'lever-api' }, 'blocked');
    await setOnboardingState(db, { provider: 'lever-api', board: 'goodco' }, 'onboarded');
    check((await decideEntryHold(db, 'https://jobs.lever.co/goodco/1')) === null && (await decideEntryHold(db, 'https://jobs.lever.co/badco/1')) === 'provider_blocked', 'an onboarded board under a blocked provider is eligible; another board inherits the provider state');
    console.log('\nmerge and duplicate never change the hold');
    const dup = await enrichPosting(db, { origin: 'email', url: 'https://www.jobleads.com/jobs/1', provider: 'gmail:alerts@jobleads.com', company: 'Acme', title: 'Manager, New York, NY', snapshot: snap });
    check(dup.outcome === 'duplicate' && (await holdOf(gmail.postingId!)) === 'provider_pending', 'a rerun is a duplicate and the posting stays held');
    const merged = await enrichPosting(db, { origin: 'email', url: 'https://jobs.example.org/3', provider: 'someone-else', company: 'Acme', title: 'SRE', snapshot: snap });
    check(merged.outcome === 'merged' && merged.postingId === manual.postingId && (await holdOf(manual.postingId!)) === 'provider_pending', 'another source of an unknown held posting merges into it and does NOT release it');
    const mergedEligible = await enrichPosting(db, { origin: 'email', url: 'https://boards.greenhouse.io/other/jobs/4', provider: 'gmail:x@y.z', company: 'Other', title: 'Data Engineer', snapshot: snap });
    check(mergedEligible.outcome === 'merged' && (await holdOf(ok.postingId!)) === null, 'a merge into an eligible posting never holds it');
    console.log('\none predicate for every reader');
    const raw = new DbDriver(path);
    void raw;
    const heldIds = [gmail.postingId!, manual.postingId!, dead.postingId!];
    const inboxIds = new Set((await listPostingsAsync(raw, {})).items.map((p) => p.id));
    const inboxAll = new Set((await listPostingsAsync(raw, { includeHeld: true })).items.map((p) => p.id));
    check(heldIds.every((id) => !inboxIds.has(id)) && heldIds.every((id) => inboxAll.has(id)), 'Pipeline reader: held postings are out of the Inbox and visible with includeHeld');
    // Task #686/#687: not held is not enough — a posting with an unresolved retrieval retry stays out until it verifies.
    const poolOpen = new Set((await db.query<{
        posting_id: number;
    }>(`SELECT p.id AS posting_id ${SCORABLE_SQL}`)).map((r) => r.posting_id));
    check(!poolOpen.has(ok.postingId!), 'ranking pool: a not-held posting with an open retry is NOT ranked until retrieval resolves');
    await db.query('DELETE FROM retrieval_retries WHERE posting_id = ?', [ok.postingId!]); // a verified retrieval deletes its retry...
    await db.query("INSERT INTO liveness_events (posting_id, result, code, checked_at) VALUES (?, 'active', 'retrieval_verified', ?)", [ok.postingId!, new Date().toISOString()]); // ...and records the verification
    const pool = new Set((await db.query<{
        posting_id: number;
    }>(`SELECT p.id AS posting_id ${SCORABLE_SQL}`)).map((r) => r.posting_id));
    check(heldIds.every((id) => !pool.has(id)) && pool.has(ok.postingId!), 'ranking pool: held postings are excluded, a resolved eligible one is ranked');
    const worked = new Set((await listQueued(db, 'pending', { eligibleOnly: true })).map((p) => p.postingId));
    const known = new Set((await listQueued(db)).map((p) => p.postingId));
    check(heldIds.every((id) => !worked.has(id)) && heldIds.every((id) => known.has(id)), 'queue: workers get eligible only, dedup/inventory still knows every held posting');
    const split = (await countByHold(db)).pending;
    check(split.held === 3 && split.held + split.eligible === (await listQueued(db, 'pending')).length, 'counts distinguish unknown/blocked holds from Adapter-eligible postings and reconcile to the queue total');
    const withReason = await db.query<{
        n: number;
    }>('SELECT COUNT(*) AS n FROM postings p JOIN posting_sources s ON s.posting_id = p.id WHERE p.onboarding_hold IS NOT NULL');
    check(withReason[0].n >= 3, 'every held posting has its reason and its provenance (source row)');
    console.log('\nretrieval keeps seeing held postings');
    const record = await getRetry(db, gmail.postingId!);
    check(record !== null && record.status === 'pending', 'a held posting is registered at the door for retrieval: held is not parked');
    await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [manual.postingId!]);
    const intake = await registerUnverifiedPostings(db, { now: new Date(NOW).toISOString() });
    check(intake.registered >= 1 && (await getRetry(db, manual.postingId!)) !== null, 'the backlog intake re-registers a held posting for retrieval');
    console.log('\nconsolidation never merges across the hold');
    const twin = await enrichPosting(db, { origin: 'ats', url: 'https://boards.greenhouse.io/other/jobs/44', provider: 'greenhouse-api', company: 'Other', title: 'Data Engineer', snapshot: snap });
    await db.exec('UPDATE postings SET onboarding_hold = ? WHERE id = ?', ['provider_pending', twin.postingId!]);
    const members = (await loadFootprints(db)).filter((f) => [ok.postingId, twin.postingId].includes(f.id));
    check(members.length === 2 && new Set(members.map((m) => m.onboardingHold ?? '')).size === 2, 'the footprint carries the hold, so a held and an eligible duplicate differ (blocked as "onboarding hold differs")');
    console.log('\npromotion only through retrieval + guard (proving cases)');
    const retrieve = (o: Partial<LadderOutcome> & Pick<LadderOutcome, 'outcome' | 'reason'>): RetryWorkerDeps['retrieve'] => async () => ({ accepted: o.outcome === 'verified', stage: 'http', retrievalUrl: 'https://x.example/1', attempts: [], ...o }) as LadderOutcome;
    const cycle = (only: number, r: RetryWorkerDeps['retrieve']) => runRetryCycle({
        db, postingIds: [only], now: () => new Date(Date.now() + 3600000), retrieve: r, log: () => undefined,
    });
    // #605: the guard says the page is another job. The posting must stay held, never eligible.
    const mismatch = await cycle(manual.postingId!, retrieve({ outcome: 'mismatch', reason: 'title_mismatch' }));
    check(mismatch.lanes.some((l) => l.attempted === 1) && (await holdOf(manual.postingId!)) === 'provider_pending', '#605 proving case: the guard was consulted (1 attempt) and a mismatch does NOT release an unknown-provider hold');
    // #5191: the email title is a list label; the verified page proves the job. The hold is released only now.
    const verified = await cycle(gmail.postingId!, retrieve({ outcome: 'verified', reason: 'title_match', page: { structured: true, titles: ['Manager of Operations'], textLength: 400, descriptionLength: 400, descriptionSource: 'json-ld', description: 'A real description of the job. '.repeat(15), text: 'A real description of the job.', company: 'Acme' } }));
    check(verified.lanes.some((l) => l.verified === 1) && (await holdOf(gmail.postingId!)) === null, '#5191 proving case: a verified retrieval through the guard releases the hold, and only that does');
    check((await holdOf(ok.postingId!)) === null && (await holdOf(dead.postingId!)) === 'board_blocked', 'promotion is per posting: other held postings are untouched');
    await db.close();
    await raw.close();
}
finally {
    rmSync(dir, { recursive: true, force: true });
}
