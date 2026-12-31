// tests/logger-disposable-dir.test.ts — the log directory is disposable (Taiga SCOPE Task #868): when the directory is
// missing — never created, or deleted after a prior write — the next normal write recreates it and appends valid JSONL.
// The recreation is src/logger.ts's own (mkdirSync recursive at write time); the test pre-creates nothing.
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, createSandbox, releaseSandbox } from './helpers.mjs';
import { writeLogLine, dayLogPath } from '../src/logger.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const sandbox = createSandbox('scope-logger-disposable-');
try {
  const logDir = join(sandbox, 'nested', 'logs'); // neither level exists
  const component = 'disposable-test';
  const write = (step: string, metadata: Record<string, unknown> = {}) =>
    writeLogLine({ logDir, component, runId: 'run-disposable', level: 'INFO', step, message: 'm', metadata });
  const lines = () => readFileSync(dayLogPath(logDir, component), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  check(!existsSync(logDir), 'precondition: the log directory does not exist');
  write('first');
  check(existsSync(logDir) && lines().length === 1 && lines()[0].step === 'first', 'a write with no log directory creates it and writes valid JSONL');

  rmSync(join(sandbox, 'nested'), { recursive: true, force: true });
  check(!existsSync(logDir), 'the log directory is deleted after a successful write');
  write('after-delete', { password: 'synthetic-not-a-real-secret-0000', keep: 'ok' });
  const [rec] = lines();
  check(existsSync(logDir) && lines().length === 1 && rec.step === 'after-delete', 'the next normal write recreates the deleted directory');
  check(rec.component === component && rec.runId === 'run-disposable' && rec.level === 'INFO' && typeof rec.ts === 'string',
    'the recreated file holds a record with the required fields');
  check(rec.metadata.password === '[REDACTED]' && rec.metadata.keep === 'ok', 'redaction is unchanged after recovery');
} finally {
  releaseSandbox(sandbox);
}
check(!readdirSync(tmpdir()).some((n) => n.startsWith('scope-logger-disposable-')), 'no test log artifact is left behind');
