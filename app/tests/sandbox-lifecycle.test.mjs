// tests/sandbox-lifecycle.test.mjs — createSandbox/releaseSandbox from
// tests/helpers.mjs must not leak scratch directories, on the disk or into
// the repo, under normal completion, a simulated failure, or a process
// interrupted before its own cleanup runs.
import { execFileSync, spawn } from 'child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync as fsRmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  pass, fail, ROOT, NODE, createSandbox, releaseSandbox, sweepOrphanSandboxes,
} from './helpers.mjs';

console.log('\nsandbox lifecycle — creation, cleanup, and orphan handling for test scratch dirs');

// 1. Creation lands under the OS temp dir, never inside the repo tree.
{
  const dir = createSandbox('scope-sandbox-lifecycle-create-');
  const insideRoot = dir.startsWith(ROOT + '/') || dir.startsWith(ROOT + '\\');
  if (existsSync(dir) && !insideRoot) {
    pass('createSandbox() creates a directory under os.tmpdir(), outside the repo tree');
  } else {
    fail(`createSandbox() placed the sandbox at an unexpected location: ${dir}`);
  }
  releaseSandbox(dir);
}

// 2. releaseSandbox() removes it after normal completion.
{
  const dir = createSandbox('scope-sandbox-lifecycle-normal-');
  writeFileSync(join(dir, 'marker.txt'), 'x');
  releaseSandbox(dir);
  if (!existsSync(dir)) {
    pass('releaseSandbox() removes the sandbox after normal completion');
  } else {
    fail('sandbox still on disk after releaseSandbox() on the normal-completion path');
  }
}

// 3. try/finally still cleans up when the guarded work throws.
{
  const dir = createSandbox('scope-sandbox-lifecycle-throw-');
  let threw = false;
  try {
    try {
      writeFileSync(join(dir, 'marker.txt'), 'x');
      throw new Error('simulated failure inside the sandboxed work');
    } finally {
      releaseSandbox(dir);
    }
  } catch {
    threw = true;
  }
  if (threw && !existsSync(dir)) {
    pass('try/finally around a thrown error still removes the sandbox');
  } else {
    fail(`sandbox survived a thrown error: threw=${threw} exists=${existsSync(dir)}`);
  }
}

// 4. No stageable garbage: a sandbox created and released never appears in
// `git status --porcelain` at any point an assertion can observe it, because
// it never lived inside the repo tree to begin with.
{
  const before = execFileSync('git', ['-C', ROOT, 'status', '--porcelain'], { encoding: 'utf-8' });
  const dir = createSandbox('scope-sandbox-lifecycle-git-');
  writeFileSync(join(dir, 'marker.txt'), 'x');
  const during = execFileSync('git', ['-C', ROOT, 'status', '--porcelain'], { encoding: 'utf-8' });
  releaseSandbox(dir);
  const after = execFileSync('git', ['-C', ROOT, 'status', '--porcelain'], { encoding: 'utf-8' });
  if (before === during && during === after) {
    pass('a sandbox in use, and after release, leaves git status unchanged');
  } else {
    fail('a sandbox affected `git status --porcelain` — it is leaking into the tracked tree');
  }
}

// 5. A process interrupted by SIGINT/SIGTERM before its own finally runs
// still has its sandbox removed, via the signal handlers createSandbox()
// registers. Exercised out-of-process: a child script creates a sandbox,
// writes a marker, prints the path, then idles; the parent sends the
// signal and confirms the directory is gone once the child exits.
async function assertSignalCleanup(signal) {
  const child = spawn(NODE, ['-e', `
    import('./tests/helpers.mjs').then(async ({ createSandbox }) => {
      const fs = await import('fs');
      const dir = createSandbox('scope-sandbox-lifecycle-signal-');
      fs.writeFileSync(dir + '/marker.txt', 'x');
      process.stdout.write(dir + '\\n');
      setInterval(() => {}, 1000);
    });
  `], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });

  const dir = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('child did not report a sandbox path in time')), 5000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const nl = out.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        resolve(out.slice(0, nl).trim());
      }
    });
    child.on('error', reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 200)); // let the child settle into its idle interval
  child.kill(signal);
  await new Promise((resolve) => child.on('exit', resolve));
  if (dir && !existsSync(dir)) {
    pass(`a sandbox is removed when the process receives ${signal} before its own cleanup runs`);
  } else {
    fail(`sandbox survived ${signal}: dir=${JSON.stringify(dir)} exists=${dir ? existsSync(dir) : 'n/a'}`);
  }
}

// 6. A fresh createSandbox() call after a prior sandbox was released starts
// clean: the new directory is empty and distinct from the old one.
{
  const first = createSandbox('scope-sandbox-lifecycle-seq-');
  writeFileSync(join(first, 'marker.txt'), 'x');
  releaseSandbox(first);
  const second = createSandbox('scope-sandbox-lifecycle-seq-');
  const clean = second !== first && readdirSync(second).length === 0;
  releaseSandbox(second);
  if (clean) {
    pass('a subsequent createSandbox() call starts from a clean, distinct directory');
  } else {
    fail(`subsequent sandbox was not clean/distinct: first=${first} second=${second}`);
  }
}

// 7. sweepOrphanSandboxes() removes a directory left behind by a run that
// never reached its own cleanup, but leaves an in-use sandbox alone.
{
  const scanDir = mkdtempSync(join(tmpdir(), 'scope-sandbox-lifecycle-scan-'));
  const orphan = mkdtempSync(join(scanDir, 'scope-sandbox-lifecycle-orphan-'));
  const inUse = createSandbox('scope-sandbox-lifecycle-inuse-');
  sweepOrphanSandboxes([
    { dir: scanDir, prefix: 'scope-sandbox-lifecycle-orphan-' },
    { dir: tmpdir(), prefix: 'scope-sandbox-lifecycle-inuse-' },
  ]);
  const orphanGone = !existsSync(orphan);
  const inUseKept = existsSync(inUse);
  releaseSandbox(inUse);
  fsRmSync(scanDir, { recursive: true, force: true });
  if (orphanGone && inUseKept) {
    pass('sweepOrphanSandboxes() removes an orphaned directory but leaves an active sandbox untouched');
  } else {
    fail(`sweep behaved unexpectedly: orphanGone=${orphanGone} inUseKept=${inUseKept}`);
  }
}

await assertSignalCleanup('SIGINT');
await assertSignalCleanup('SIGTERM');
