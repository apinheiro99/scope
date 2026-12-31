// tests/env-guard.ts — process.env leak guard for the in-process suite runner
// (Taiga SCOPE Story #75 / Task #76). Discovered suites share this process's
// env, so a suite that sets, changes or deletes a variable without restoring
// it silently contaminates every suite sorting after it (the root cause behind
// Story #63 / Task #74). The guard snapshots env before a suite, diffs it
// after, and reports every difference. It never hides a leak: the caller fails
// the run, and only afterwards restores the snapshot so one leaker does not
// cascade into false failures elsewhere.

export type EnvSnapshot = Record<string, string | undefined>;
export type EnvLeakKind = 'added' | 'changed' | 'removed';
export interface EnvLeak {
  name: string;
  kind: EnvLeakKind;
}

/** One explicit, justified allowance: this suite may leave these variables altered. */
export interface EnvLeakException {
  vars: readonly string[];
  reason: string;
}

/**
 * Suites allowed to leave env altered, keyed by path relative to the app root
 * (e.g. `tests/foo.test.ts`). Empty on purpose: an entry needs a non-empty
 * `reason`, and a leak is a bug to fix in the suite before it is an exception.
 */
export const ENV_LEAK_EXCEPTIONS: Readonly<Record<string, EnvLeakException>> = {};

export function snapshotEnv(env: NodeJS.ProcessEnv = process.env): EnvSnapshot {
  return { ...env };
}

export function diffEnv(before: EnvSnapshot, env: NodeJS.ProcessEnv = process.env): EnvLeak[] {
  const leaks: EnvLeak[] = [];
  for (const name of Object.keys(env)) {
    if (!(name in before)) leaks.push({ name, kind: 'added' });
    else if (before[name] !== env[name]) leaks.push({ name, kind: 'changed' });
  }
  for (const name of Object.keys(before)) {
    if (!(name in env)) leaks.push({ name, kind: 'removed' });
  }
  return leaks.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Put env back exactly as snapshotted (delete additions, restore changes and removals). */
export function restoreEnv(before: EnvSnapshot, env: NodeJS.ProcessEnv = process.env): void {
  for (const name of Object.keys(env)) if (!(name in before)) delete env[name];
  for (const [name, value] of Object.entries(before)) if (value !== undefined) env[name] = value;
}

/**
 * Throws if an exception entry has no justification: an unexplained allowance
 * is just a masked leak.
 */
export function assertExceptionsJustified(exceptions: Readonly<Record<string, EnvLeakException>>): void {
  for (const [suite, ex] of Object.entries(exceptions)) {
    if (typeof ex.reason !== 'string' || ex.reason.trim() === '') {
      throw new Error(`env leak exception for ${suite} has no justification (reason is required)`);
    }
    if (!Array.isArray(ex.vars) || ex.vars.length === 0) {
      throw new Error(`env leak exception for ${suite} lists no variables`);
    }
  }
}

/** Leaks not covered by an explicit exception for this suite. */
export function unexpectedLeaks(
  suite: string,
  leaks: readonly EnvLeak[],
  exceptions: Readonly<Record<string, EnvLeakException>> = ENV_LEAK_EXCEPTIONS,
): EnvLeak[] {
  assertExceptionsJustified(exceptions);
  const allowed = new Set(exceptions[suite]?.vars ?? []);
  return leaks.filter((l) => !allowed.has(l.name));
}

export function formatEnvLeaks(suite: string, leaks: readonly EnvLeak[]): string {
  const list = leaks.map((l) => `${l.name} (${l.kind})`).join(', ');
  return `${suite} leaked process.env — ${list}. Restore every variable the suite sets, changes or deletes (try/finally), or add an explicit justified entry to ENV_LEAK_EXCEPTIONS in tests/env-guard.ts`;
}

/**
 * Runner entry point: diff env against `before`, restore it, and return the
 * failure message for any unexcused leak (null when clean). Restoration happens
 * after the diff, so the leak is always reported and never masked.
 */
export function guardEnv(suite: string, before: EnvSnapshot, env: NodeJS.ProcessEnv = process.env): string | null {
  const leaks = unexpectedLeaks(suite, diffEnv(before, env));
  restoreEnv(before, env);
  return leaks.length > 0 ? formatEnvLeaks(suite, leaks) : null;
}
