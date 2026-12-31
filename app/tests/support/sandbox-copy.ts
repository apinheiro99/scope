// tests/support/sandbox-copy.ts — recursive workspace copy for throwaway test sandboxes (Task #845).
import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Never copied, at any depth: dependency trees, git metadata and generated build output. Nothing run from a
// sandbox copy reads them (module resolution is served by a node_modules symlink), a nested web/node_modules is
// ~400 MB, and web/.next is a build tree that exhausted /tmp (ENOSPC) in the full validation run (Issue #843).
export const EXCLUDE_AT_ANY_DEPTH = new Set(['node_modules', '.git', '.next']);

// `exclude` entries are workspace dirs/files matched by basename ONLY at `root`, so nested subdirs named like a
// workspace dir (data/, reports/) still get copied.
export function copyDirSync(src: string, dest: string, root: string, exclude: string[] = []): void {
  const name = src.split(/[\\/]/).pop() as string;
  if (EXCLUDE_AT_ANY_DEPTH.has(name)) return;
  if (dirname(src) === root && exclude.includes(name)) return;
  if (statSync(src).isDirectory()) {
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(src)) copyDirSync(join(src, entry), join(dest, entry), root, exclude);
  } else {
    copyFileSync(src, dest);
  }
}
