// tests/architecture/applications-md-not-an-input.test.ts — guardrail for Taiga SCOPE Task #839 (Story #836, Issue #834).
//
// RULE: PostgreSQL test database `applications` is the only operational source of application facts; data/applications.md is a generated,
// export-only view. No production code reads the file back as an input: the only read of it is the explicit one-time
// `tracker.ts import` admin action. Readers use lib/read/applications.ts (or the DB-rendered text from lib/tracker-write.ts),
// writers persist through writeTrackerMarkdown, and nothing re-syncs from the file automatically.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail } from '../helpers.mjs';
import { APP_ROOT, listAppFiles } from '../support/canonical-layout.ts';

// The file is addressed through one of these names; a read of any of them is a read of the generated view.
const TRACKER_FILE_NAMES = '(?:APPS_FILE|APPLICATIONS_PATH|MD_PATH|DEFAULT_TRACKER_PATH|DEFAULT_APPS_FILE|trackerPath|appsFile|appsPath)';
const FILE_READ = new RegExp(`\\b(?:readFileSync|readFile|readIfExists)\\(\\s*(?:${TRACKER_FILE_NAMES}\\b|['"\`][^'"\`]*applications\\.md)`);
const TRANSACTION_READ = /\btrackerTransaction\.read\s*\(|\btransaction\.read\s*\(/;
const AUTO_RESYNC = /\b(?:ensureFresh|syncIndex)\b/;

export const readsTrackerFile = (source: string): boolean => FILE_READ.test(source) || TRANSACTION_READ.test(source);
export const resyncsAutomatically = (source: string): boolean => AUTO_RESYNC.test(source);

// tracker.ts owns the explicit import (and its --check); tracker-utils.mjs defines the transaction object itself.
const ALLOWED_READERS = new Set(['src/tracker/service.ts', 'src/tracker/utils.mjs']);

console.log('\napplications.md is not an input guardrail');

const production = listAppFiles().filter((rel) => /\.(ts|tsx|mjs|js)$/.test(rel) && !rel.startsWith('tests/'));
const readers: string[] = [];
const resyncers: string[] = [];
for (const rel of production) {
  const src = readFileSync(join(APP_ROOT, rel), 'utf8');
  if (!ALLOWED_READERS.has(rel) && readsTrackerFile(src)) readers.push(rel);
  if (resyncsAutomatically(src)) resyncers.push(rel);
}
if (readers.length === 0) pass(`no production source reads data/applications.md back as an input (${production.length} files scanned)`);
else fail(`these files read the generated applications.md:\n    ${readers.join('\n    ')}`);
if (resyncers.length === 0) pass('nothing re-syncs the database from the markdown automatically');
else fail(`automatic markdown re-sync still referenced:\n    ${resyncers.join('\n    ')}`);

// The allowed exception is real and narrow: tracker.ts reads the file only inside the explicit import path.
const trackerSrc = readFileSync(join(APP_ROOT, 'src/tracker/service.ts'), 'utf8');
if (/async function importCmd\b/.test(trackerSrc) && !resyncsAutomatically(trackerSrc)) pass('tracker.ts keeps the file read behind the explicit import command only');
else fail('tracker.ts no longer has the explicit import command, or still re-syncs automatically');

// negative fixtures: the guardrail must fail for a regression
if (readsTrackerFile("const md = readFileSync(APPS_FILE, 'utf-8');") && readsTrackerFile("readFileSync('data/applications.md', 'utf8')")
    && readsTrackerFile('const content = trackerTransaction.read();')) pass('negative fixture: a read of the generated file is detected');
else fail('negative fixture: a markdown read was not detected');
if (resyncsAutomatically('ensureFresh(db, states);') && resyncsAutomatically('syncIndex(db, states)')) pass('negative fixture: an automatic re-sync is detected');
else fail('negative fixture: an automatic re-sync was not detected');
if (!readsTrackerFile("readFileSync(join(dir, 'status-log.tsv'), 'utf-8')") && !readsTrackerFile('const rows = readTrackerText();')) pass('reads of other files and the DB-rendered text are not flagged');
else fail('an unrelated read was reported as a markdown read');
