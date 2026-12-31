// tests/env-guard.test.ts — process.env leak guard (Taiga SCOPE Story #75 /
// Task #76). Proves the diff reports added/changed/removed variables, that an
// explicit exception needs a justification, that restoreEnv() puts env back,
// and that guardEnv (the runner's entry point) reports then restores a leak.
// Mutations target private objects, except one probe variable on process.env
// that is always restored.
import { pass, fail } from './helpers.mjs';
import {
  snapshotEnv,
  diffEnv,
  restoreEnv,
  unexpectedLeaks,
  assertExceptionsJustified,
  formatEnvLeaks,
  guardEnv,
  ENV_LEAK_EXCEPTIONS,
} from './env-guard.ts';

console.log('\ntests/env-guard.ts — process.env leak guard (Task #76)');

function check(cond: boolean, ok: string, bad: string) {
  if (cond) pass(ok);
  else fail(bad);
}

// 1. diff: no change, then added / changed / removed.
const env: NodeJS.ProcessEnv = { KEEP: '1', CHANGE: 'a', REMOVE: 'x' };
const before = snapshotEnv(env);
check(diffEnv(before, env).length === 0, 'diff: unchanged env reports no leak', 'diff: unchanged env reported a leak');

env.ADDED = 'new';
env.CHANGE = 'b';
delete env.REMOVE;
const leaks = diffEnv(before, env);
const kinds = Object.fromEntries(leaks.map((l) => [l.name, l.kind]));
check(
  leaks.length === 3 && kinds.ADDED === 'added' && kinds.CHANGE === 'changed' && kinds.REMOVE === 'removed',
  'diff: added, changed and removed variables are each reported with their kind',
  `diff: wrong result ${JSON.stringify(leaks)}`,
);

// 2. the failure message names the suite, each variable and the kind.
const msg = formatEnvLeaks('tests/x.test.ts', leaks);
check(
  msg.includes('tests/x.test.ts') && msg.includes('ADDED (added)') && msg.includes('CHANGE (changed)') && msg.includes('REMOVE (removed)'),
  'message: names the suite and every leaked variable with its kind',
  `message: unclear — ${msg}`,
);

// 3. restoreEnv puts everything back exactly.
restoreEnv(before, env);
check(
  diffEnv(before, env).length === 0 && env.CHANGE === 'a' && env.REMOVE === 'x' && !('ADDED' in env),
  'restore: additions deleted, changes and removals restored',
  `restore: env still differs ${JSON.stringify(env)}`,
);

// 4. exceptions: explicit + justified only; unexplained ones are rejected.
const justified = { 'tests/x.test.ts': { vars: ['ADDED'], reason: 'sets a fixture flag read by a later phase of the same suite' } };
const remaining = unexpectedLeaks('tests/x.test.ts', leaks, justified).map((l) => l.name).sort().join(',');
check(remaining === 'CHANGE,REMOVE', 'exception: only the explicitly allowed variable is excused', `exception: remaining=${remaining}`);
check(
  unexpectedLeaks('tests/other.test.ts', leaks, justified).length === 3,
  'exception: an allowance for one suite does not excuse another',
  'exception: allowance leaked to another suite',
);
for (const [label, bad] of [
  ['empty reason', { 'tests/x.test.ts': { vars: ['A'], reason: '   ' } }],
  ['no variables', { 'tests/x.test.ts': { vars: [], reason: 'because' } }],
] as const) {
  let threw = false;
  try {
    assertExceptionsJustified(bad);
  } catch {
    threw = true;
  }
  check(threw, `exception: rejected when it has ${label}`, `exception: accepted an entry with ${label}`);
}
check(
  Object.keys(ENV_LEAK_EXCEPTIONS).length === 0 || (assertExceptionsJustified(ENV_LEAK_EXCEPTIONS), true),
  'exception: the committed ENV_LEAK_EXCEPTIONS list is empty or fully justified',
  'exception: committed list is invalid',
);

// 5. guardEnv (the runner's entry point) on the real process.env: a leaking
// suite is reported AND the env is restored; a clean one returns null.
const PROBE = 'SCOPE_ENV_GUARD_PROBE';
const snap = snapshotEnv();
process.env[PROBE] = 'leaked';
const leakMsg = guardEnv('tests/leaky.test.ts', snap);
check(
  leakMsg !== null && leakMsg.includes(`${PROBE} (added)`) && !(PROBE in process.env),
  'guardEnv: a leaked variable is reported, then the env is restored',
  `guardEnv: leakMsg=${leakMsg} restored=${!(PROBE in process.env)}`,
);
process.env[PROBE] = 'tmp';
delete process.env[PROBE];
check(guardEnv('tests/clean.test.ts', snap) === null, 'guardEnv: a suite that restores env passes', 'guardEnv: clean suite flagged');
check(diffEnv(snap).length === 0, 'guardEnv: this suite itself leaves process.env untouched', 'guardEnv: this suite leaked env');
