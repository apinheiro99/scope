// tests/support/tracker-fixture.ts — loads a Markdown tracker fixture into a sandbox database.
// The database is the only operational source of the tracker (Taiga SCOPE Task #839); applications.md is a generated view.
// A test that wants rows in a sandbox writes its fixture file and seeds the sandbox DB with this explicit import, the same
// admin action an operator would run (`node src/tracker/service.ts import`).
import { PROCESS_TIMEOUT_MS } from './process-timeout.ts';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function seedTrackerDb({ tracker, db, env = {} }: { tracker: string; db: string; env?: Record<string, string | undefined> }): void {
  const base = env.SCOPE_TEST_DATABASE_URL ?? process.env.SCOPE_TEST_DATABASE_URL;
  if (!base) throw new Error('SCOPE_TEST_DATABASE_URL is required for tracker fixtures');
  execFileSync(process.execPath, [join(ROOT, 'src/tracker/service.ts'), 'import'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...env,
      SCOPE_TEST_DATABASE_URL: base,
      SCOPE_DATABASE_URL: '',
      SCOPE_DB: db,
      SCOPE_TRACKER: tracker,
      SCOPE_TRACKER_DB: db,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: PROCESS_TIMEOUT_MS,
  });
}

/**
 * For the shared script runner (tests/helpers.mjs `run`): the first time a script runs against a sandbox whose tracker
 * file exists but whose sandbox database does not, load the fixture into that database. It mirrors the operator's
 * explicit `tracker.ts import`, only ever touches a database under the temp dir, and never reseeds an existing one.
 */
const seededTrackerTargets = new Set<string>();

export function seedTrackerFixtureOnce(env: Record<string, string | undefined> | undefined): void {
  const tracker = env?.SCOPE_TRACKER;
  const db = env?.SCOPE_TRACKER_DB ?? env?.SCOPE_DB;
  if (!tracker || !db || seededTrackerTargets.has(db) || !existsSync(tracker)) return;
  if (!/^postgres(?:ql)?:\/\//i.test(db) && !resolve(db).startsWith(resolve(tmpdir()))) return;
  try {
    seedTrackerDb({ tracker, db, env });
    seededTrackerTargets.add(db);
  } catch {
    /* an unparseable fixture is a scenario of its own: the script then runs against an empty database */
  }
}
