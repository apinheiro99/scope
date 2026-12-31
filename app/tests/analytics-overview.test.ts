// Analytics aggregates and the /screens/analytics route on an isolated temp database.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';
import { restoreEnv, snapshotEnv } from './env-guard.ts';

const sandbox = createSandbox('analytics-overview-');
const savedEnv = snapshotEnv();
process.env.SCOPE_DB = join(sandbox, 'scope-test.db');
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');
process.env.SCOPE_BACKUP_DIR = join(sandbox, 'backups');
process.env.SCOPE_LOG_STDOUT = '0';

const imp = (p: string) => import(pathToFileURL(join(ROOT, p)).href);
const { buildServer } = await imp('src/observability-api/server.ts');
const { getDriver, resetDbForTests } = await imp('src/observability-api/db.ts');
const { readAnalytics } = await imp('src/analytics/overview.ts');
const check = (ok: boolean, msg: string, detail?: unknown) => (ok ? pass(msg) : fail(`${msg} — ${JSON.stringify(detail)}`));

resetDbForTests();
const db = getDriver();
const app = buildServer();
try {
  const now = Date.parse('2026-06-15T12:00:00.000Z');
  const empty = await readAnalytics(db, 7, now);
  check(empty.total === 0 && empty.daily.length === 7 && empty.companies.length === 0, 'an empty period reports zeros for every day', empty);

  for (const [title, created, provider] of [['Engineer', '2026-06-15T01:00:00Z', 'alpha'], ['engineer ', '2026-06-14T01:00:00Z', 'alpha'], ['Old', '2026-01-01T00:00:00Z', 'beta']]) {
    const [p] = await db.query('INSERT INTO postings (title, created_at, updated_at, posted_at) VALUES (?, ?, ?, ?) RETURNING id', [title, created, created, created]);
    await db.exec('INSERT INTO posting_sources (posting_id, provider, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)', [p.id, provider, created, created]);
  }
  const a = await readAnalytics(db, 7, now);
  check(a.total === 2 && a.sources.join() === 'alpha' && a.daily[6].counts[0] === 1 && a.daily[5].counts[0] === 1, 'counts only the period, per day and source', a);
  check(a.titles.length === 1 && a.titles[0].count === 2, 'titles group without regard to case or spaces', a.titles);
  check(a.age[0].count === 1 && a.age[1].count === 1, 'age comes from the posted date', a.age);
  check(a.match.scored === 0 && a.match.unscored === 2, 'postings without a match are not given one', a.match);

  const ok = await app.inject({ url: `/screens/analytics?p=${encodeURIComponent('{"days":90}')}` });
  check(ok.statusCode === 200 && ok.json().data.view.daily.length === 90, 'the route serves the chosen period', ok.body);
  const bad = await app.inject({ url: `/screens/analytics?p=${encodeURIComponent('{"days":12}')}` });
  check(bad.statusCode === 400, 'an unsupported period is refused', bad.body);
} finally {
  await app.close();
  await db.close();
  resetDbForTests();
  restoreEnv(savedEnv);
  releaseSandbox(sandbox);
}
