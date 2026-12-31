#!/usr/bin/env node
/**
 * reconcile-pipeline.ts — Sync the pending posting queue with batch-state.tsv
 *
 * THE PROBLEM
 * batch-runner.sh records every evaluated offer in batch/batch-state.tsv, but
 * it never marks the posting as processed. Offers processed via batch mode
 * therefore stay `pending` forever — the next scan and the next
 * `SCOPE pipeline` run both re-surface them, and they get evaluated
 * again (duplicate reports, duplicate tracker rows).
 *
 * WHAT THIS DOES
 * For each `completed` / `skipped` entry in batch-state.tsv whose URL belongs
 * to a posting still `pending`, and whose report exists on disk, set that
 * posting's queue_state to `processed` (postings.queue_state, Story #254).
 *
 * Idempotent: a posting already processed is a no-op. Safe to run after every batch.
 *
 * Run: node src/cli/reconcile-pipeline.ts [--dry-run] [--state <path>] [--pipeline <path>]
 */

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveDbPath, openDriver } from '../lib/pipeline-db-path.ts';
import { listQueued, setQueueState } from '../posting-queue-store.ts';

const SCOPE_HOME = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DRY_RUN = process.argv.includes('--dry-run');

if (process.argv.includes('-h') || process.argv.includes('--help')) {
  console.log('Usage: node src/cli/reconcile-pipeline.ts [--dry-run] [--state <path>] [--pipeline <path>]');
  console.log('  Marks batch-processed postings as processed in the pending queue.');
  process.exit(0);
}

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

// Constrain user-supplied --state/--pipeline paths to the repository tree, so a
// crafted path cannot read from or overwrite files outside the project.
// Symlinks are resolved first (realpathSync) so an in-repo symlink cannot
// smuggle the real target outside the tree past a purely lexical check.
function resolveInsideRepo(inputPath: string | null, fallbackPath: string, flag: string): string {
  const abs = resolve(inputPath || fallbackPath);
  let repoReal: string;
  let targetReal: string;
  try {
    repoReal = realpathSync(SCOPE_HOME);
    // The target may not exist yet (e.g. a fresh --pipeline path); fall back to
    // its parent directory so the symlink-resolved boundary check still applies.
    targetReal = existsSync(abs) ? realpathSync(abs) : realpathSync(dirname(abs));
  } catch {
    console.error(`Invalid ${flag}: cannot resolve path (${abs})`);
    process.exit(1);
  }
  const rel = relative(repoReal, targetReal);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    console.error(`Invalid ${flag}: path must stay inside the repository (${abs})`);
    process.exit(1);
  }
  // Reject a directory target early instead of failing later with an unhandled EISDIR.
  if (existsSync(abs) && statSync(abs).isDirectory()) {
    console.error(`Invalid ${flag}: expected a file, not a directory (${abs})`);
    process.exit(1);
  }
  return abs;
}

// `--pipeline` keeps its lane-isolation meaning (#2271): the default maps to the
const canonicalPipelinePath = join(process.env.SCOPE_PRIVATE_DIR || SCOPE_HOME, 'data/pipeline.md');
const pipelineFile = resolveInsideRepo(argValue('--pipeline'), canonicalPipelinePath, '--pipeline');
const dbPath = deriveDbPath(pipelineFile);
const stateFile = resolveInsideRepo(argValue('--state'), join(SCOPE_HOME, 'batch/batch-state.tsv'), '--state');
const reportsDir = join(process.env.SCOPE_PRIVATE_DIR || SCOPE_HOME, 'reports');

if (!existsSync(stateFile)) {
  console.log('No batch-state.tsv found — nothing to reconcile.');
  process.exit(0);
}

// columns: id  url  status  started_at  completed_at  report_num  score  error  retries
const done = new Map<string, { reportNum: string }>();
for (const line of readFileSync(stateFile, 'utf-8').split(/\r?\n/)) {
  if (!line.trim() || line.startsWith('id\t')) continue;
  const c = line.split('\t');
  if (c.length < 7) continue;
  const [, url, status, , , reportNum] = c;
  // "completed" and "skipped" (below --min-score) both produced a report.
  if (status !== 'completed' && status !== 'skipped') continue;
  if (!url || !url.trim()) continue;
  done.set(url.trim(), { reportNum: (reportNum || '').trim() });
}

if (done.size === 0) {
  console.log('No completed batch entries in batch-state.tsv — nothing to reconcile.');
  process.exit(0);
}

let reportFiles: string[] = [];
try { reportFiles = readdirSync(reportsDir).filter((f) => f.endsWith('.md')); } catch { /* no reports dir */ }

function hasReport(reportNum: string): boolean {
  if (!reportNum || reportNum === '-') return false;
  const n = parseInt(reportNum, 10);
  if (Number.isNaN(n)) return false;
  return reportFiles.some((f) => {
    const m = f.match(/^(\d+)-/);
    return !!m && parseInt(m[1], 10) === n;
  });
}

const db = await openDriver(dbPath);
try {
  const moved: { postingId: number; num: string; company: string; role: string }[] = [];
  for (const posting of await listQueued(db, 'pending')) {
    const entry = posting.url ? done.get(posting.url) : undefined;
    if (!entry) continue; // not processed → stays pending
    if (!hasReport(entry.reportNum)) {
      // No report on disk — leave it pending rather than record work with no evidence.
      console.warn(`⚠️  ${posting.url} — batch reports report #${entry.reportNum || '?'} but no reports/${entry.reportNum || '?'}-*.md found; left pending.`);
      continue;
    }
    moved.push({ postingId: posting.postingId, num: entry.reportNum, company: posting.company, role: posting.title });
  }

  console.log('=== Reconcile posting queue ===');
  if (moved.length === 0) {
    console.log('✅ queue already in sync — nothing to reconcile.');
  } else {
    console.log(`🔄 ${moved.length} processed entr${moved.length === 1 ? 'y' : 'ies'} moved pending → processed:`);
    for (const m of moved) console.log(`   + #${parseInt(m.num, 10)} ${m.company} — ${m.role}`);
    if (DRY_RUN) {
      console.log('(dry-run — no changes written)');
    } else {
      await db.transaction(async (tx) => {
        for (const m of moved) await setQueueState(tx, m.postingId, 'processed');
      });
      console.log('✅ postings.queue_state (PostgreSQL) updated');
    }
  }
} finally {
  await db.close();
}
