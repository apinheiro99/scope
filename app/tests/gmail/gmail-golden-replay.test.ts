// tests/gmail/gmail-golden-replay.test.ts — golden replay of the REAL Gmail Intake
// (Taiga SCOPE Story #187 / Task #200, Epic #186 gate G0). The real child
// (`tsx src/gmail-intake.ts --apply`) runs against a sandbox DB with Google faked at
// the HTTPS transport; the synthetic corpus (tests/support/gmail-golden-corpus.ts)
// pins current persisted output INCLUDING known defects (#178/#179/#180/#182). Later
// stories that move Email Intake behind the intake queue must reproduce this file
// byte for byte; a deliberate behavior change regenerates it in its own reviewed commit.
//
// Regenerate: SCOPE_UPDATE_GOLDEN=1 node tests/run-suites.ts --only gmail/gmail-golden-replay
// Sandbox only: temp DB/key/logs; never app/PostgreSQL test database.
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail, ROOT } from '../helpers.mjs';
import { createSandbox, startFakeGoogle, fakeTokenJson } from '../support/gmail-fault-harness.ts';
import { GOLDEN_MESSAGES, goldenPlan } from '../support/gmail-golden-corpus.ts';

const GOLDEN_FILE = join(ROOT, 'tests', 'fixtures', 'golden', 'gmail-intake-replay.json');
const norm = (v: unknown) => (v == null ? v : String(v).replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:PORT'));

const sandbox = await createSandbox();
const google = await startFakeGoogle();
try {
  await sandbox.seedToken(fakeTokenJson());
  google.setPlan(goldenPlan(google.port));
  // Sequential on purpose: with concurrency > 1 the insertion order (and who wins a duplicate) is a race.
  await sandbox.db.exec("INSERT INTO runtime_settings (key, value, updated_at) VALUES ('concurrency', '1', '2026-10-09T00:00:00.000Z') ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at");

  const surfaces = await sandbox.run({ mode: 'redirect', port: google.port });
  if (surfaces.row?.status === 'completed') pass('real intake child ran to completion against the sandbox');
  else fail(`intake run did not complete: ${JSON.stringify(surfaces.row)}`);

  const q = (sql: string) => sandbox.db.query(sql) as Promise<any[]>;
  const queue = (await q('SELECT p.queue_state, p.posted_at, ps.canonical_url FROM postings p JOIN posting_sources ps ON ps.posting_id = p.id ORDER BY p.id, ps.id')).map((r) => ({
    queueState: r.queue_state, postedAt: r.posted_at, canonicalUrl: norm(r.canonical_url),
  }));
  const postings = (await q(
    `SELECT ps.provider, ps.canonical_url, p.title AS posting_title, c.name AS company, s.source_method, s.content_type, s.capture_status,
            f.title AS fact_title, f.company_name AS fact_company, f.extraction_method
       FROM postings p
       JOIN posting_sources ps ON ps.posting_id = p.id
       LEFT JOIN companies c ON c.id = p.company_id
       LEFT JOIN posting_snapshots s ON s.posting_source_id = ps.id
       LEFT JOIN posting_facts f ON f.posting_id = p.id
      ORDER BY ps.id`,
  )).map((r) => ({
    provider: r.provider, canonicalUrl: norm(r.canonical_url), postingTitle: r.posting_title, company: r.company,
    snapshot: { sourceMethod: r.source_method, contentType: r.content_type, captureStatus: r.capture_status },
    fact: { title: r.fact_title, company: r.fact_company, extractionMethod: r.fact_method ?? r.extraction_method },
  }));
  const processed = (await q('SELECT message_id FROM gmail_intake_processed_messages ORDER BY message_id')).map((r) => r.message_id);
  // The decision trail is canonical JSONL now (component gmail-intake-audit); the entry fields travel under `metadata`.
  const auditDir = sandbox.logDir;
  const decisions = (existsSync(auditDir) ? readdirSync(auditDir).filter((n) => /^gmail-intake-audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort() : [])
    .flatMap((n) => readFileSync(join(auditDir, n), 'utf8').split('\n').filter(Boolean))
    .map((l) => JSON.parse(l).metadata)
    .map((e) => ({ id: e.id, decision: e.decision, matched: e.matched_denylist_term ?? null, messageType: e.message_type ?? null, rawUrl: norm(e.raw_url), canonicalUrl: norm(e.canonical_url), resolveStatus: e.resolve_status ?? null, company: e.company ?? null, title: e.title ?? null }));

  const actual = {
    corpus: GOLDEN_MESSAGES.map((m) => ({ id: m.id, pins: m.pins })),
    processedMessages: processed,
    decisions,
    queue,
    postings,
  };
  const actualJson = JSON.stringify(actual, null, 2) + '\n';

  if (process.env.SCOPE_UPDATE_GOLDEN === '1') {
    writeFileSync(GOLDEN_FILE, actualJson);
    pass(`golden file regenerated: tests/fixtures/golden/gmail-intake-replay.json (${queue.length} queued postings, ${postings.length} postings)`);
  } else if (!existsSync(GOLDEN_FILE)) {
    fail('golden file missing: run once with SCOPE_UPDATE_GOLDEN=1');
  } else if (readFileSync(GOLDEN_FILE, 'utf8') === actualJson) {
    pass(`replay reproduces the golden output byte for byte (${GOLDEN_MESSAGES.length} messages, ${queue.length} queued postings, ${postings.length} postings)`);
  } else {
    fail('replay differs from tests/fixtures/golden/gmail-intake-replay.json');
    const want = readFileSync(GOLDEN_FILE, 'utf8').split('\n');
    const got = actualJson.split('\n');
    for (let i = 0, shown = 0; i < Math.max(want.length, got.length) && shown < 8; i++) {
      if (want[i] !== got[i]) { console.log(`      line ${i + 1}\n        golden: ${want[i]}\n        actual: ${got[i]}`); shown++; }
    }
  }
} finally {
  await google.close();
  await sandbox.cleanup();
}
