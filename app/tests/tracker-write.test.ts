// tests/tracker-write.test.ts — regression tests for lib/tracker-write.ts
// (ADR-0008 in Atlas: data/applications.md is DB-first — the DB is written,
// then the markdown file is regenerated FROM it, never independently
// mutated). See set-status-tests.ts / tests/mark-pdf-ready.test.mjs /
// tests/merge-tracker-url-dedup.test.ts for the consumer-level coverage of
// this same write path through the CLIs that actually use it.

import { pass, fail } from './helpers.mjs';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { writeTrackerMarkdown } from '../lib/tracker-write.ts';


const STATES_YML = `
states:
  - id: evaluated
    label: Evaluated
  - id: applied
    label: Applied
  - id: rejected
    label: Rejected
`;

const CANONICAL_TRACKER = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|------|-------|--------|-----|--------|-------|
| 1 | 2026-06-01 | Acme | Engineer | 4.0/5 | Evaluated | ❌ | — | — |
| 2 | 2026-06-02 | Globex | Designer | 3.5/5 | Evaluated | ❌ | — | — |
`;

const VIA_TRACKER = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | Via | Notes |
|---|------|---------|------|-------|--------|-----|--------|-----|-------|
| 1 | 2026-06-01 | Acme | Engineer | 4.0/5 | Evaluated | ❌ | — | Hays | — |
`;

const DUP_ID_TRACKER = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|------|-------|--------|-----|--------|-------|
| 5 | 2026-06-01 | Acme | Engineer | 4.0/5 | Evaluated | ❌ | — | — |
| 5 | 2026-06-02 | Globex | Designer | 3.5/5 | Evaluated | ❌ | — | — |
`;

/** Isolated sandbox: its own states.yml + scope-test, cwd chdir'd into it. */
async function withSandbox(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-write-test-'));
  mkdirSync(join(dir, 'templates'), { recursive: true });
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'templates', 'states.yml'), STATES_YML);
  const originalCwd = process.cwd();
  process.chdir(dir);
  try {
    return await fn(dir);
  } finally {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  }
}

await withSandbox(async () => {
  // -------------------------------------------------------------------
  // Basic DB-first write: content persists, is byte-consistent on rewrite
  // -------------------------------------------------------------------
  {
    const { rendered } = await writeTrackerMarkdown(CANONICAL_TRACKER, { mdPath: 'data/applications.md' });
    if (rendered.includes('Acme') && rendered.includes('Globex')) {
      pass('writeTrackerMarkdown persists both rows and renders them back');
    } else {
      fail(`unexpected rendered content: ${rendered}`);
    }
    const onDisk = readFileSync('data/applications.md', 'utf-8');
    if (onDisk === rendered) pass('the file on disk matches the DB-rendered text exactly');
    else fail('file on disk diverged from the DB-rendered text');
  }

  // -------------------------------------------------------------------
  // Idempotent re-write: writing the DB-rendered text back produces the
  // identical result (no drift across repeated writes)
  // -------------------------------------------------------------------
  {
    const first = (await writeTrackerMarkdown(CANONICAL_TRACKER, { mdPath: 'data/applications.md' })).rendered;
    const second = (await writeTrackerMarkdown(first, { mdPath: 'data/applications.md' })).rendered;
    if (first === second) pass('re-writing DB-rendered text back through the write path is idempotent');
    else fail(`re-write drifted:\n--- first ---\n${first}\n--- second ---\n${second}`);
  }

  // -------------------------------------------------------------------
  // Duplicate tracker id: refused, nothing changed (fail closed)
  // -------------------------------------------------------------------
  {
    await writeTrackerMarkdown(CANONICAL_TRACKER, { mdPath: 'data/applications.md' });
    const before = readFileSync('data/applications.md', 'utf-8');
    let threw = false;
    try {
      await writeTrackerMarkdown(DUP_ID_TRACKER, { mdPath: 'data/applications.md' });
    } catch (e) {
      threw = /appears on more than one row/.test(e.message);
    }
    const after = readFileSync('data/applications.md', 'utf-8');
    if (threw && after === before) {
      pass('a genuine duplicate tracker number is refused (fail closed), tracker file untouched');
    } else {
      fail(`duplicate-id guard did not fail closed as expected (threw=${threw})`);
    }
  }

  // -------------------------------------------------------------------
  // Extra column (Via) round-trips losslessly
  // -------------------------------------------------------------------
  {
    const { rendered } = await writeTrackerMarkdown(VIA_TRACKER, { mdPath: 'data/applications.md' });
    if (/\| Via \|/.test(rendered) && /\| Hays \|/.test(rendered)) {
      pass('an extra Via column round-trips through the DB-first write, header and value both preserved');
    } else {
      fail(`Via column did not round-trip: ${rendered}`);
    }
  }

  // -------------------------------------------------------------------
  // writeFile: false performs the DB write without touching the filesystem
  // -------------------------------------------------------------------
  {
    await writeTrackerMarkdown(CANONICAL_TRACKER, { mdPath: 'data/applications.md' });
    const before = readFileSync('data/applications.md', 'utf-8');
    const { rendered } = await writeTrackerMarkdown(
      CANONICAL_TRACKER.replace('| 1 | 2026-06-01 | Acme | Engineer | 4.0/5 | Evaluated |', '| 1 | 2026-06-01 | Acme | Engineer | 4.0/5 | Applied |'),
      { mdPath: 'data/applications.md', writeFile: false },
    );
    const after = readFileSync('data/applications.md', 'utf-8');
    if (after === before && rendered.includes('Applied')) {
      pass('writeFile:false updates the DB and returns the rendered text without touching the file');
    } else {
      fail('writeFile:false either touched the file or failed to update the DB');
    }
  }
});
