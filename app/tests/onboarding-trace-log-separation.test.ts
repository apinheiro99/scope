// tests/onboarding-trace-log-separation.test.ts — Task #740 / Issue #734: high-volume child output must not suppress the
// structured onboarding trace. Throw-away log dir and a reduced day cap; the real logs/ and the real DB are never touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pass, fail, ROOT } from './helpers.mjs';
import { createLogger, captureStream, resolveLogDir } from '../src/logger.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const savedDir = process.env.SCOPE_LOG_DIR;
const savedCap = process.env.SCOPE_LOG_MAX_FILE_BYTES;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-trace-sep-'));
const readJsonl = (f: string) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const filesOf = (component: string) => fs.readdirSync(tmp).filter((n) => n.startsWith(`${component}-`));
try {
  process.env.SCOPE_LOG_DIR = tmp;
  process.env.SCOPE_LOG_MAX_FILE_BYTES = '6000';
  console.log('\nchild process output cannot starve the trace file');
  const orchestrator = createLogger({ component: 'onboarding-orchestrator', jobId: 'onboarding-orchestrator', mirror: false });
  const trace = createLogger({ component: 'onboarding-trace', jobId: 'onboarding-orchestrator', mirror: false });
  const stream = new Readable({ read() {} });
  const flush = captureStream(orchestrator, 'run-1', stream, 'stdout');
  for (let i = 0; i < 300; i++) stream.push(`child line ${i} ${'x'.repeat(80)}\n`);
  stream.push(null);
  await new Promise((done) => stream.once('end', done)); // 'data' is delivered asynchronously
  flush();
  for (let i = 0; i < 12; i++) trace.write({ runId: 'run-1', level: 'INFO', event: `trace.item.result`, status: 'info', metadata: { n: i, access_token: 'not-a-abc123secretvalue' } });

  const orch = readJsonl(path.join(tmp, filesOf('onboarding-orchestrator')[0]!));
  const tr = readJsonl(path.join(tmp, filesOf('onboarding-trace')[0]!));
  check(orch.some((l) => l.event === 'log.truncated'), 'the child-output file hits its cap and says so with an explicit log.truncated marker');
  check(orch.filter((l) => l.event === 'process.output').length < 300, 'child output past the cap is dropped, not silently kept');
  check(tr.filter((l) => l.event === 'trace.item.result').length === 12 && !tr.some((l) => l.event === 'log.truncated'), 'every structured trace event is kept in its own file, with its own cap untouched');
  check(filesOf('onboarding-trace').length === 1 && filesOf('onboarding-orchestrator').length === 1, 'trace and child output are separate day files (separately queryable components)');
  check(!JSON.stringify(tr).includes('not-a-abc123secretvalue'), 'redaction applies to trace metadata');

  console.log('\na diagnostic log failure never takes the caller down');
  const blocked = path.join(tmp, 'not-a-dir');
  fs.writeFileSync(blocked, 'x');
  process.env.SCOPE_LOG_DIR = blocked;
  let threw = false;
  try { trace.write({ runId: 'run-2', level: 'INFO', event: 'trace.pass.start', status: 'info', metadata: {} }); } catch { threw = true; }
  check(!threw && resolveLogDir() === blocked, 'writing to an unusable log directory does not throw');

  console.log('\nthe Health log viewer can read both onboarding sources');
  const { LOG_COMPONENTS } = await import('../src/observability/component-log.ts');
  check(['onboarding-orchestrator', 'onboarding-trace'].every((c) => LOG_COMPONENTS.includes(c)), 'onboarding-orchestrator and onboarding-trace are whitelisted components');
  const run = fs.readFileSync(path.join(ROOT, 'src', 'onboarding-orchestrator-run.ts'), 'utf8');
  check(/traceLogger\.prune\(logPolicy\.retentionDays\)/.test(run), 'the trace file is pruned by the retention policy (no other owner prunes it)');
} finally {
  if (savedDir === undefined) delete process.env.SCOPE_LOG_DIR; else process.env.SCOPE_LOG_DIR = savedDir;
  if (savedCap === undefined) delete process.env.SCOPE_LOG_MAX_FILE_BYTES; else process.env.SCOPE_LOG_MAX_FILE_BYTES = savedCap;
  fs.rmSync(tmp, { recursive: true, force: true });
}
