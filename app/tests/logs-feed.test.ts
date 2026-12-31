// tests/logs-feed.test.ts — the Logs screen: one redacted, filterable feed over every component's day files, plus the raw files.
// Throw-away log dir; the real logs/ and the real DB are never touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pass, fail } from './helpers.mjs';
import { createLogger } from '../src/logger.ts';
import { readLogFeed, readRawLog } from '../src/observability/component-log.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const savedDir = process.env.SCOPE_LOG_DIR;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-logs-feed-'));
try {
  process.env.SCOPE_LOG_DIR = tmp;
  console.log('\nlog feed');
  const scan = createLogger({ component: 'scan', jobId: 'scan', mirror: false });
  const web = createLogger({ component: 'web', jobId: 'web', mirror: false });
  scan.write({ runId: 'r1', level: 'INFO', event: 'scan.start', message: 'scan started', metadata: { portals: 3 } });
  web.write({ runId: 'r2', level: 'WARN', event: 'web.slow', message: 'slow request api_key=not-a-key-123456', metadata: {} });
  scan.write({ runId: 'r1', level: 'ERROR', event: 'scan.fail', message: 'portal unreachable', metadata: { portal: 'greenhouse' } });
  fs.writeFileSync(path.join(tmp, 'notes.txt'), 'not a log');

  const all = readLogFeed({});
  check(all.entries.length === 3 && all.entries[0]!.event === 'scan.fail', 'every component is merged, newest first');
  check(all.components.join() === 'scan,web', 'the component list comes from the files that exist');
  check(all.counters.total === 3 && all.counters.warnings === 1 && all.counters.errors === 1, 'counters describe the window');
  check(!JSON.stringify(all).includes('not-a-key-123456'), 'secret-shaped text is redacted');
  check(readLogFeed({ component: 'web' }).entries.length === 1, 'component filter');
  check(readLogFeed({ level: 'ERROR' }).entries.map((e) => e.event).join() === 'scan.fail', 'level filter');
  const found = readLogFeed({ search: 'GREENHOUSE' });
  check(found.entries.length === 1 && found.matched === 1 && found.counters.total === 3, 'search reads message and metadata and leaves the counters alone');
  const one = readLogFeed({ shown: 1 });
  check(one.entries.length === 1 && one.matched === 3, 'only the requested number of rows is returned, and the match count says how many there are');
  check(readLogFeed({ search: 'not-a-key-123456' }).matched === 0, 'search cannot probe a redacted value');

  console.log('\nraw log files');
  const name = all.files.find((f) => f.component === 'web')!.name;
  const raw = readRawLog(name);
  check(all.files.length === 2 && raw.text.includes('web.slow') && !raw.text.includes('not-a-key-123456'), 'a listed file is read as written, redacted');
  for (const bad of ['notes.txt', '../etc/passwd', 'scan-1999-01-01.jsonl']) {
    let status = 0;
    try { readRawLog(bad); } catch (e) { status = (e as { httpStatus?: number }).httpStatus ?? 0; }
    check(status === 404, `only listed log files are readable (${bad})`);
  }
} finally {
  if (savedDir === undefined) delete process.env.SCOPE_LOG_DIR; else process.env.SCOPE_LOG_DIR = savedDir;
  fs.rmSync(tmp, { recursive: true, force: true });
}
