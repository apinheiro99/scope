// tests/sandbox-copy.test.ts — the recursive sandbox copy skips generated build output (Task #845, Issue #843).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail, createSandbox, releaseSandbox } from './helpers.mjs';
import { copyDirSync } from './support/sandbox-copy.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const sandbox = createSandbox('scope-sandbox-copy-');

try {
  const src = join(sandbox, 'src');
  const put = (rel: string) => {
    const file = join(src, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'x');
  };
  for (const rel of ['keep.txt', 'web/page.ts', 'web/.next/cache/big.bin', 'web/node_modules/dep/index.js', 'web/.git/HEAD', '.next/root.js', 'data/skip.txt', 'nested/data/keep.txt']) put(rel);

  const dest = join(sandbox, 'dest');
  copyDirSync(src, dest, src, ['data']);

  check(existsSync(join(dest, 'keep.txt')) && existsSync(join(dest, 'web', 'page.ts')), 'ordinary files are copied');
  check(!existsSync(join(dest, 'web', '.next')), 'a nested web/.next build tree is not copied');
  check(!existsSync(join(dest, '.next')), 'a root .next build tree is not copied');
  check(!existsSync(join(dest, 'web', 'node_modules')) && !existsSync(join(dest, 'web', '.git')), 'nested node_modules and .git are still skipped');
  check(!existsSync(join(dest, 'data')), 'a root workspace dir in the exclude list is skipped');
  check(existsSync(join(dest, 'nested', 'data', 'keep.txt')), 'a nested dir named like a workspace dir is still copied');
} finally {
  releaseSandbox(sandbox);
}
