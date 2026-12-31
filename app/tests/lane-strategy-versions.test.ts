// tests/lane-strategy-versions.test.ts — Taiga SCOPE Task #782 (Story #780, migration v60): versioned reusable lane strategies.
// Promotion records an immutable fingerprinted version atomically with Active; leaving Active invalidates it; an invalidated
// fingerprint needs fresh Discovery proof (no revalidation loop); a lane without a usable strategy is never promoted or guessed.
// Real migrations, throw-away DB (never the operational one).
import { proofOfSpec } from './support/lane-recipe-fixture.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { beginDiscoveryRun, finishDiscoveryRun, getLane, listVersions, promoteWithStrategy, routeOf, StaleProofError, transition } from '../src/lane-strategy-catalog.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const throws = async (fn: () => Promise<unknown> | unknown): Promise<boolean> => { try {
    await fn();
    return false;
}
catch {
    return true;
} };
const dir = mkdtempSync(join(tmpdir(), 'scope-lane-versions-'));
const T = (m: number) => `2026-10-19T12:${String(m).padStart(2, '0')}:00.000Z`;
try {
    const db = new DbDriver(join(dir, 'v.db'));
    const events = async (lane: string) => (await db.query<{
        event: string;
    }>('SELECT event FROM lane_strategy_history WHERE lane = ? ORDER BY seq', [lane])).map((r) => r.event);
    console.log('\npromotion records an immutable fingerprinted version with Active');
    const gh = await promoteWithStrategy(db, 'greenhouse-api', { reason: 't', evidence: 'proof', now: T(0) });
    const v1 = await listVersions(db, 'greenhouse-api');
    check(gh.lifecycle === 'active' && gh.currentVersionId === v1[0].id && v1.length === 1 && v1[0].version === 1 && v1[0].status === 'valid' && /^[0-9a-f]{64}$/.test(v1[0].fingerprint), 'built-in lane: Active points at version 1 with a sha256 fingerprint');
    check((await routeOf(db, 'greenhouse-api')) === 'execution', 'Active with a version routes to Execution');
    await promoteWithStrategy(db, 'greenhouse-api', { now: T(1) });
    check((await listVersions(db, 'greenhouse-api')).length === 1, 'promoting the same fingerprint again creates no new version');
    check(await throws(() => promoteWithStrategy(db, 'unknown.example', { now: T(1) })), 'a lane with no authoritative strategy cannot be promoted (nothing is synthesized)');
    console.log('\nrecipe lane: spec change = new version; older version survives');
    const recipe = (id: number, spec: string, status: string) => db.query("INSERT INTO provider_recipes (id, provider, board, version, status, spec_json, schema_version, created_by, created_at, updated_at) VALUES (?, 'jobs.acme.example','',?,?,?,1,'t',?,?)", [id, id, status, spec, T(0), T(0)]);
    await recipe(901, '{"read":{"b":2,"a":1}}', 'active');
    await promoteWithStrategy(db, 'jobs.acme.example', { proof: await proofOfSpec(db, 'jobs.acme.example', '{"read":{"b":2,"a":1}}', T(2)), now: T(2) }); // a new recipe fingerprint needs a run-bound Discovery proof (Task #791/#893)
    const r1 = (await listVersions(db, 'jobs.acme.example'))[0];
    check(r1.version === 1 && r1.kind === 'recipe' && r1.recipeId === 901, 'recipe lane records version 1 with its recipe reference');
    await db.query("UPDATE provider_recipes SET status = 'retired' WHERE id = 901");
    await recipe(902, '{"read":{"a":9}}', 'active');
    await promoteWithStrategy(db, 'jobs.acme.example', { proof: await proofOfSpec(db, 'jobs.acme.example', '{"read":{"a":9}}', T(3)), now: T(3) });
    let rv = await listVersions(db, 'jobs.acme.example');
    check(rv.length === 2 && rv[1].version === 2 && (await getLane(db, 'jobs.acme.example'))!.currentVersionId === rv[1].id && rv[0].status === 'invalidated' && rv[0].invalidatedReason === 'superseded', 'a changed spec is version 2; version 1 is kept and marked superseded');
    await db.query("UPDATE provider_recipes SET status = 'retired' WHERE id = 902");
    await recipe(903, '{"read":{"a":1,"b":2}}', 'active'); // same content as v1, different key order and recipe id
    check(await throws(() => promoteWithStrategy(db, 'jobs.acme.example', { now: T(4) })), 'the fingerprint ignores key order and ids: the older content is recognised as version 1');
    check(((await db.query('SELECT 1 FROM lane_strategy_versions WHERE lane = ?', ['jobs.acme.example'])).length) === 2, '... and no third version was created');
    console.log('\nrevalidation does not loop; fresh Discovery proof reactivates');
    await transition(db, 'greenhouse-api', 'revalidating', { reason: 'revalidate', now: T(5) });
    let g = (await listVersions(db, 'greenhouse-api'))[0];
    check(g.status === 'invalidated' && g.invalidatedReason === 'revalidate' && (await getLane(db, 'greenhouse-api'))!.currentVersionId === null, 'leaving Active invalidates the current version and clears the pointer');
    check((await events('greenhouse-api')).includes('strategy_version_invalidated'), 'the invalidation is an append-only history event');
    let err: unknown;
    try {
        await promoteWithStrategy(db, 'greenhouse-api', { now: T(6) });
    }
    catch (e) {
        err = e;
    }
    check(err instanceof StaleProofError, 'the just-invalidated fingerprint is refused without proof (no loop)');
    await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'canary_ladder_clean' });
    check((await getLane(db, 'greenhouse-api'))!.lifecycle === 'revalidating', 'an onboarded seed cannot re-promote it either: held in Revalidating');
    check(await throws(() => promoteWithStrategy(db, 'greenhouse-api', { proof: { runId: 77, epoch: 99 }, now: T(7) })), 'a proof naming a run the lane never started is refused');
    const stale = await beginDiscoveryRun(db, 'greenhouse-api', 70, T(8));
    const nowEpoch = (await getLane(db, 'greenhouse-api'))!.runEpoch;
    check(stale.epoch === nowEpoch && nowEpoch > (g.invalidatedEpoch ?? 0), 'a Discovery run started after the invalidation has a later epoch');
    check(await throws(() => promoteWithStrategy(db, 'greenhouse-api', { proof: stale, now: T(9) })), 'a run that only STARTED is not proof (not finalized)');
    await finishDiscoveryRun(db, 'greenhouse-api', stale, T(9)); // finalized without proving anything
    check(await throws(() => promoteWithStrategy(db, 'greenhouse-api', { proof: stale, now: T(9) })), 'a finished run that did not prove a strategy is refused');
    const fresh = await beginDiscoveryRun(db, 'greenhouse-api', 75, T(9));
    await finishDiscoveryRun(db, 'greenhouse-api', fresh, T(9), 'proved');
    const back = await promoteWithStrategy(db, 'greenhouse-api', { proof: fresh, evidence: 'fresh', now: T(9) });
    const vs = await listVersions(db, 'greenhouse-api');
    check(back.lifecycle === 'active' && vs.length === 1 && vs[0].version === 1 && vs[0].status === 'valid' && vs[0].proofRunId === 75, 'with fresh proof the SAME version 1 is reactivated (not renumbered), proof recorded');
    const ev = await events('greenhouse-api');
    check(ev.includes('strategy_version_reactivated') && ev.filter((e) => e === 'strategy_version_invalidated').length === 1, 'invalidation and reactivation are both in the history stream');
    console.log('\nolder strategy returns only with fresh proof');
    await db.query("UPDATE provider_recipes SET status = 'active' WHERE id = 903");
    check(await throws(() => promoteWithStrategy(db, 'jobs.acme.example', { now: T(10) })), 'the superseded version 1 is refused without proof');
    // a run that proved a DIFFERENT fingerprint (version 2) cannot reactivate version 1
    await db.query("UPDATE provider_recipes SET status = 'retired' WHERE id = 903");
    await db.query("UPDATE provider_recipes SET status = 'active' WHERE id = 902");
    const other = await beginDiscoveryRun(db, 'jobs.acme.example', 74, T(10));
    await finishDiscoveryRun(db, 'jobs.acme.example', other, T(10), 'proved');
    await db.query("UPDATE provider_recipes SET status = 'retired' WHERE id = 902");
    await db.query("UPDATE provider_recipes SET status = 'active' WHERE id = 903");
    check(await throws(() => promoteWithStrategy(db, 'jobs.acme.example', { proof: other, now: T(10) })), 'a finished run that proved another fingerprint does not reactivate this one');
    const p2 = await beginDiscoveryRun(db, 'jobs.acme.example', 71, T(11));
    await finishDiscoveryRun(db, 'jobs.acme.example', p2, T(11), 'proved');
    const old = await promoteWithStrategy(db, 'jobs.acme.example', { proof: p2, now: T(12) });
    rv = await listVersions(db, 'jobs.acme.example');
    check(old.lifecycle === 'active' && rv.length === 2 && old.currentVersionId === rv[0].id && rv[0].status === 'valid', 'with fresh proof the older version 1 is current again (still two versions)');
    console.log('\ncatalog invariants hold at the SQL level');
    await db.query("INSERT INTO lane_strategy_catalog (lane, lifecycle, reason, lifecycle_changed_at, created_at, updated_at) VALUES ('other.example','discovery','x',?,?,?)", [T(0), T(0), T(0)]);
    check(await throws(() => db.query("UPDATE lane_strategy_catalog SET lifecycle = 'active', strategy_kind = 'builtin' WHERE lane = 'other.example'")), 'raw SQL cannot make a lane Active without a valid current version');
    check(await throws(() => db.query("UPDATE lane_strategy_catalog SET current_version_id = ? WHERE lane = 'other.example'", [vs[0].id])), "a lane cannot point at another lane's version");
    await db.close();
}
finally {
    rmSync(dir, { recursive: true, force: true });
}
