// tests/gmail/gmail-fault-recovery.test.ts — recovery after fault removal, the
// re-enable -> Unknown -> first faulty run semantics (ADR-0040), a real import
// path, a local dependency of the import, and overlap protection
// (Taiga SCOPE Story #131). Real child + scheduler + API + Health over a sandbox DB.
//
// Run: node tests/run-suites.ts --only gmail/gmail-fault-recovery
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createSandbox, startFakeGoogle, closedPort, fakeTokenJson, CANARY } from '../support/gmail-fault-harness.ts';
import { SCENARIOS } from '../support/gmail-fault-matrix.ts';

const href = (...p: string[]) => pathToFileURL(join(ROOT, ...p)).href;
const { DIAGNOSIS_LABELS } = await import(href('src', 'lib', 'operational', 'health-issues.ts'));
const { claimOccurrence } = await import(href('lib', 'scheduler-occurrence-store.ts'));

const g = await startFakeGoogle();
const dead = await closedPort();
const sb = await createSandbox();
const ctx = { g, dead };
const redirect = { mode: 'redirect', port: g.port };

try {
  // ---- 1. recovery: for each fault family, remove the fault and the cause must disappear ----
  const families = ['no token stored', 'token is not JSON', 'connection refused', 'DNS resolution failure', 'token endpoint never answers (request timeout)',
    'invalid_client', 'messages.list 503', 'messages.list 429', 'messages.list returns {}', 'exception inside the intake (unexpected message shape)', 'exit code outside the map'];
  for (const name of families) {
    const s = SCENARIOS.find((x) => x.name === name)!;
    await sb.seedToken(s.token === undefined ? fakeTokenJson() : s.token);
    g.setPlan(s.plan ?? null);
    const bad = await sb.run(s.fault(ctx), { timeoutMs: s.timeoutMs });
    // remove the fault: valid credential, healthy Google, no injection
    await sb.seedToken(fakeTokenJson());
    g.setPlan(null);
    const good = await sb.run(redirect);
    const ok = bad.row.status === 'failed' && bad.row.failure_class === s.expect.cls && good.row.status === 'completed' && good.row.failure_class === null && good.row.error_message === null
      && good.api.occurrence.latest.failureClass === null && good.health === undefined;
    if (ok) pass(`recovery from "${name}": ${bad.row.failure_class} -> completed, no failureClass, no Health issue`);
    else fail(`recovery from "${name}" incomplete: ${JSON.stringify({ bad: bad.row.failure_class, good: good.row.status, cls: good.row.failure_class, health: good.health?.title })}`);
  }

  // ---- 2. the injected cause is replaced by the real baseline cause (invalid_grant) ----
  {
    await sb.seedToken(fakeTokenJson());
    g.setPlan(null);
    const net = await sb.run({ mode: 'refuse', port: dead });
    g.setPlan((k) => (k === 'token' ? { status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } } : undefined));
    const real = await sb.run(redirect);
    if (net.row.failure_class === 'network' && real.row.failure_class === 'auth_invalid_grant' && real.health?.diagnosis === DIAGNOSIS_LABELS.emailAuth && real.health.actions.some((a: any) => /renew/i.test(a.label))) {
      pass('network (injected) -> fault removed -> the real invalid_grant cause is reported again, with the renewal action back');
    } else fail(`cause did not switch back: ${net.row.failure_class} -> ${real.row.failure_class}`);
  }

  // ---- 3. re-enable semantics survive fault injection (ADR-0040) ----
  {
    g.setPlan((k) => (k === 'token' ? { status: 400, body: { error: 'invalid_grant', error_description: 'x' } } : undefined));
    const before = await sb.run(redirect);
    await sb.setEnabled(false);
    const off = await sb.read();
    await sb.setEnabled(true);
    const awaiting = await sb.read();
    // first run after the flip, with a network fault, must decide: Critical with the network cause (not the stale invalid_grant)
    const first = await sb.run({ mode: 'refuse', port: dead });
    await sb.setEnabled(false);
    await sb.setEnabled(true);
    const awaiting2 = await sb.read();
    g.setPlan(null);
    const healthy = await sb.run(redirect);
    const okOff = off.api.configured.enabled === false;
    const okAwait = awaiting.health?.diagnosis === DIAGNOSIS_LABELS.waitingFirstRun && awaiting.health.severity === 'unknown' && awaiting2.health?.diagnosis === DIAGNOSIS_LABELS.waitingFirstRun;
    const okFirst = first.row.failure_class === 'network' && first.health?.severity === 'error' && first.health.diagnosis === DIAGNOSIS_LABELS.providerUnreachable;
    if (before.row.failure_class === 'auth_invalid_grant' && okOff && okAwait && okFirst && healthy.row.status === 'completed' && healthy.health === undefined) {
      pass('Disabled -> re-enabled is Unknown ("Waiting for first run") despite an old invalid_grant; first faulty run -> Critical with the NEW cause (network); next re-enable -> Unknown again; first good run -> Healthy');
    } else fail(`re-enable semantics broken: ${JSON.stringify({ off: off.api.configured.enabled, awaiting: awaiting.health?.diagnosis, first: first.row.failure_class, firstSeverity: first.health?.severity, awaiting2: awaiting2.health?.diagnosis, healthy: healthy.row.status })}`);
  }

  // ---- 4. a real import path: valid message -> pipeline row; second run is a duplicate, never a second row ----
  {
    const link = `http://127.0.0.1:${g.port}/careers/42/`;
    const message = { id: 'm1', labelIds: ['L1'], payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'Acme - Platform Engineer' }, { name: 'From', value: 'Jobs <noreply@acme.test>' }], body: { data: Buffer.from(`New job: ${link}`).toString('base64url') } } };
    g.setPlan((k) => (k === 'list' ? { body: { messages: [{ id: 'm1' }], resultSizeEstimate: 1 } } : k === 'get' ? { body: message } : undefined));
    const first = await sb.run(redirect);
    const rows1 = (await sb.db.query('SELECT COUNT(*) AS c FROM postings'))[0].c;
    const second = await sb.run(redirect);
    const rows2 = (await sb.db.query('SELECT COUNT(*) AS c FROM postings'))[0].c;
    if (first.row.status === 'completed' && second.row.status === 'completed' && rows1 === 1 && rows2 === 1) pass('valid message: completed, exactly one posting; re-processing it is a duplicate (still one row)');
    else fail(`import path wrong: ${first.row.status}/${second.row.status} rows ${rows1}/${rows2}`);

    // local dependency of the import: the pipeline database cannot be opened -> local_dependency naming it.
    // Start from a clean slate: the queue remembers a delivered message (Story #191), so the earlier runs' item is cleared too.
    for (const t of ['posting_enrichment_events', 'requirements', 'compensation_bands', 'posting_facts', 'posting_snapshots', 'posting_sources', 'scoring_runs', 'job_liveness', 'liveness_events', 'posting_scores', 'postings']) await sb.db.exec(`DELETE FROM ${t}`);
    await sb.db.exec('DELETE FROM intake_items');
    const broken = await sb.run({ ...redirect, env: { SCOPE_DATABASE_URL: 'postgresql://127.0.0.1:1/scope' } });
    if (broken.row.status === 'failed' && broken.row.failure_class === 'local_dependency' && /127\.0\.0\.1|ECONNREFUSED|connect/i.test(broken.row.error_message) && broken.health?.diagnosis === DIAGNOSIS_LABELS.localDependency) {
      pass(`canonical database unavailable -> local_dependency "${broken.row.error_message.slice(0, 60)}..." (not unknown, not a false success)`);
    } else fail(`pipeline dependency failure misreported: ${JSON.stringify(broken.row)}`);

    // and removing it recovers (the message is retried: it was not checkpointed)
    const back = await sb.run(redirect);
    const rows3 = (await sb.db.query('SELECT COUNT(*) AS c FROM postings'))[0].c;
    if (back.row.status === 'completed' && rows3 === 1) pass('dependency restored: the unprocessed message is imported on the next run (nothing lost)');
    else fail(`no recovery after dependency failure: ${back.row.status} rows ${rows3}`);
  }

  // ---- 5. no orphan processes after a watchdog kill ----
  {
    g.setPlan((k) => (k === 'list' ? { hang: true } : undefined));
    await sb.run({ ...redirect, args: ['--provider-timeout-ms', '600000'] }, { timeoutMs: 3000 });
    await new Promise((r) => setTimeout(r, 1500));
    const left = spawnSync('pgrep', ['-f', `--config ${sb.dir}`], { encoding: 'utf8' }).stdout.trim();
    if (left === '') pass('after the watchdog ended a hung run no intake process (tsx wrapper or node child) is left running');
    else fail(`orphan processes: ${left}`);
  }

  // ---- 5b. partial failure: one message fails, the others are processed; the failed one is retried, not lost ----
  {
    const ok = (id: string) => ({ id, payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'hello' }, { name: 'From', value: 'x@y.test' }], body: { data: Buffer.from('no links here').toString('base64url') } } });
    let failM2 = true;
    g.setPlan((k, req) => (k === 'list' ? { body: { messages: [{ id: 'a1' }, { id: 'a2' }], resultSizeEstimate: 2 } }
      : k === 'get' ? (req.url!.includes('/a2') && failM2 ? { status: 500, body: { error: { code: 500, message: 'x' } } } : { body: ok(req.url!.includes('/a2') ? 'a2' : 'a1') }) : undefined));
    // the harness clears the checkpoint before each run, so assert on the run's own saved checkpoint
    await sb.seedToken(fakeTokenJson());
    const partial = await sb.run(redirect);
    const saved = (await sb.db.query("SELECT message_id FROM gmail_intake_processed_messages ORDER BY message_id")).map((r: any) => r.message_id);
    if (partial.row.status === 'completed' && JSON.stringify(saved) === JSON.stringify(['a1'])) pass('1 of 2 messages fails to fetch: run completes, only the fetched message is checkpointed (the failed one is retried next cycle)');
    else fail(`partial failure handling wrong: ${partial.row.status} checkpoint=${JSON.stringify(saved)}`);
    failM2 = false;
  }

  // ---- 6. overlap: the same occurrence slot can be claimed exactly once ----
  {
    const slot = new Date(Date.UTC(2030, 0, 1, 10, 0, 0)).toISOString();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => claimOccurrence(sb.db, { jobKey: 'gmail-intake', scheduledFor: slot, runId: `race-${i}` })));
    const other = await claimOccurrence(sb.db, { jobKey: 'gmail-intake', scheduledFor: new Date(Date.UTC(2030, 0, 1, 10, 10, 0)).toISOString(), runId: 'next' });
    if (results.filter(Boolean).length === 1 && other) pass('8 concurrent claims of one slot -> exactly one wins (the others must not run); the next slot is still claimable');
    else fail(`overlap protection failed: ${JSON.stringify(results)} next=${other}`);
  }

  // ---- 7. nothing in this whole sequence (logs, audit log, every occurrence row) carries a credential ----
  {
    const rows = JSON.stringify(await sb.db.query('SELECT * FROM scheduler_occurrences'));
    const blob = `${sb.corpus()}\n${rows}`;
    const leaked = Object.entries(CANARY).filter(([, v]) => blob.includes(v)).map(([k]) => k);
    if (leaked.length === 0) pass('after the full recovery sequence no credential canary is present in any log, audit log or occurrence row');
    else fail(`secret canaries leaked: ${leaked.join(', ')}`);
  }
} finally {
  await g.close();
  await sb.cleanup();
}
