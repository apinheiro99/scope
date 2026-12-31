// tests/support/private-dir.ts — tests never write the owner's files (the person's private folder and master key).
// Importing this module isolates the process, so helpers, stacks and `--import` all use it the same way.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

const DIR = 'SCOPE_PRIVATE_DIR';
const KEY = 'SCOPE_MASTER_KEY_PATH';

const isInside = (path: string, folder: string): boolean => resolve(path).startsWith(resolve(folder) + sep);
/** A location a test may write: anything inside the OS temp dir. */
const isReal = (path: string | undefined): path is string => Boolean(path) && !isInside(path!, tmpdir());

export function assertThrowawayPrivateDir(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of [DIR, KEY]) {
    if (isReal(env[name])) throw new Error(`refusing to test against ${name}=${env[name]}: it is not inside ${tmpdir()}`);
  }
}

/**
 * Replaces inherited real locations with a throwaway folder. A stack that starts a server passes `required`: with the
 * variable unset, an env file of the web app could still point the server at the real folder.
 */
export function useThrowawayPrivateDir(env: NodeJS.ProcessEnv = process.env, { required = false } = {}): void {
  const owner = env[DIR];
  const needsDir = isReal(owner) || (required && !owner);
  if (needsDir) {
    const dir = mkdtempSync(join(tmpdir(), 'scope-test-private-'));
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
    env[DIR] = dir;
  }
  if (isReal(env[KEY]) || (needsDir && !env[KEY])) env[KEY] = join(env[DIR] || mkdtempSync(join(tmpdir(), 'scope-test-key-')), 'secrets', 'master-key');
  // Settings naming single files inside the real folder (tracker, profile, portals...) fall back to the throwaway one.
  if (isReal(owner)) for (const [name, value] of Object.entries(env)) if (value && isInside(value, owner)) delete env[name];
}

useThrowawayPrivateDir();
