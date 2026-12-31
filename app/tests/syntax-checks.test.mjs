// tests/syntax-checks.test.mjs — node --check over every root .mjs script,
// via a bounded worker pool (#2387).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { PROCESS_TIMEOUT_MS } from './support/process-timeout.ts';
import { execFile } from 'child_process';
import { readdirSync } from 'fs';
import { promisify } from 'util';
import { pass, fail, ROOT, NODE } from './helpers.mjs';

// ── 1. SYNTAX CHECKS ────────────────────────────────────────────

console.log('1. Syntax checks');

const mjsFiles = readdirSync(ROOT).filter(f => f.endsWith('.mjs'));

// `node --check` parses a file and exits; it runs no user code, touches no
// shared state, and its result depends on nothing but that one file. Spawning
// the 100+ root scripts one at a time was pure process-startup latency, so they
// go through a bounded pool instead (#2387). Results are collected by index and
// reported afterwards in the original readdir order, so the log stays
// byte-identical to the sequential version regardless of completion order.
const SYNTAX_POOL_SIZE = 8;
const execFileAsync = promisify(execFile);
const syntaxOk = new Array(mjsFiles.length);
const syntaxDetail = new Array(mjsFiles.length);
let nextSyntaxIdx = 0;

// A bare catch reports a child killed on timeout, or one that never spawned, as
// "has syntax errors" — sending the reader hunting for a parse error that does
// not exist. Keep enough of the child's own diagnosis to tell those apart.
const describeCheckFailure = (err) => {
  if (err?.killed || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT') {
    return `node --check timed out after ${PROCESS_TIMEOUT_MS}ms${err.signal ? ` (signal ${err.signal})` : ''}`;
  }
  const stderr = String(err?.stderr ?? '').trim();
  if (!stderr) return `no stderr (exit ${err?.code ?? 'unknown'})`;
  const clipped = stderr.length > 2000
    ? `${stderr.slice(0, 2000)}\n    ... (${stderr.length - 2000} more chars)`
    : stderr;
  return clipped.replace(/\n/g, '\n    ');
};

const syntaxWorker = async () => {
  for (let i = nextSyntaxIdx++; i < mjsFiles.length; i = nextSyntaxIdx++) {
    try {
      await execFileAsync(NODE, ['--check', mjsFiles[i]], { cwd: ROOT, timeout: PROCESS_TIMEOUT_MS });
      syntaxOk[i] = true;
    } catch (err) {
      syntaxOk[i] = false;
      syntaxDetail[i] = describeCheckFailure(err);
    }
  }
};
await Promise.all(
  Array.from({ length: Math.min(SYNTAX_POOL_SIZE, mjsFiles.length) }, syntaxWorker)
);
mjsFiles.forEach((f, i) => {
  if (syntaxOk[i]) {
    pass(`${f} syntax OK`);
  } else {
    fail(`${f} has syntax errors\n    ${syntaxDetail[i] ?? 'no diagnostic captured'}`);
  }
});

