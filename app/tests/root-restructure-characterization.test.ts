// tests/root-restructure-characterization.test.ts — characterization safety net for
// root-level CLIs that previously had no direct tests.
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pass, fail, ROOT, NODE } from './helpers.mjs';

const check = (ok: boolean, what: string, detail = '') => ok ? pass(what) : fail(`${what}${detail ? ` — ${detail}` : ''}`);
const run = (script: string, args: string[] = [], cwd = ROOT) => spawnSync(NODE, [join(ROOT, script), ...args], { cwd, encoding: 'utf8', env: process.env, timeout: 120000 });

console.log('\nroot restructure — uncovered CLI characterization');

// eval-golden.ts: help contract + deterministic offline replay gate.
{
  const help = run('src/cli/eval/golden.ts', ['--help']);
  check(help.status === 0 && /golden-set eval harness/.test(help.stdout) && /--replay/.test(help.stdout), 'eval-golden --help preserves its CLI contract');
  const replay = run('src/cli/eval/golden.ts', ['--replay', '--model', 'cheap-stub']);
  check(replay.status === 0 && /archetype agreement/.test(replay.stdout) && /✅ PASS/.test(replay.stdout), 'eval-golden replay remains offline/deterministic and passes the shipped golden set', replay.stderr || replay.stdout);
}

// role-profile CLIs: help must stay DB-independent.
for (const [script, marker] of [
  ['src/cli/role-profile/eval.mjs', 'deterministic N-profile job fit check'],
  ['src/cli/role-profile/manage.mjs', 'CRUD for role_profiles'],
] as const) {
  const help = run(script, ['--help']);
  check(help.status === 0 && help.stdout.includes(marker), `${script} --help exits 0 without opening operational state`, help.stderr);
}

// role-profile-eval fails closed on a missing explicit JD file before DB access.
{
  const r = run('src/cli/role-profile/eval.mjs', ['--file', '/definitely/missing/scope-jd.txt']);
  check(r.status === 1 && /file not found/.test(r.stderr), 'role-profile-eval missing --file fails closed with a clear error');
}
