/**
 * tests/ci-full-test-orchestration.test.ts — guards for the GitLab full-test orchestration and the standalone
 * timing contract (Task #905, round 7).
 *
 * Pipeline 259 died twice on whole-suite SIGTERMs and, because `test:all` short-circuits with `&&`, never ran web
 * or visual. These checks pin the three things that fix that: core/web/visual run independently and report one
 * combined result, a suite's declared budget is read exactly as written, and a genuinely hung child still fails.
 */

import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import * as yaml from 'js-yaml';
import { pass, fail, run, NODE } from './helpers.mjs';
import { declaredTimeoutMs } from './support/canonical-layout.ts';
import { selectShard } from './support/suite-discovery.ts';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const CI = join(APP, '..', '.gitlab-ci.yml');

function check(label: string, cond: boolean, detail = '') {
  if (cond) pass(label);
  else fail(`${label}${detail ? ` — ${detail}` : ''}`);
}

console.log('\n1. GitLab validation follows the shared pipeline model');
{
  const doc = yaml.load(readFileSync(CI, 'utf8')) as any;
  check('tests run in a child pipeline planned by the shared splitter', doc['test-plan']?.script?.join(' ').includes('tools/ci/test-split.mjs plan') && doc['Tests']?.trigger?.strategy === 'depend');
  const config = (await import(pathToFileURL(join(APP, '..', 'tools', 'ci', 'test-config.mjs')).href)).default;
  check('core, web, browser and visual are separate groups', ['core', 'web', 'browser', 'visual'].every((g) => config.groups[g]));
  check('the image is built only after the publication gate, lint, types and tests', JSON.stringify(doc['Build Release']?.needs) === JSON.stringify(['Public Release Check', 'Lint', 'Type Check', 'Tests']));
}


console.log('\n2. six core shards partition work exactly once');
{
  const sample = Array.from({ length: 137 }, (_, i) => `suite-${i}`);
  const shards = Array.from({ length: 6 }, (_, i) => selectShard(sample, i + 1, 6));
  const flattened = shards.flat();
  check('six shards cover every discovered item', flattened.length === sample.length);
  check('six shards contain no duplicates', new Set(flattened).size === sample.length);
  check('six shards preserve the complete item set', [...flattened].sort().join('|') === [...sample].sort().join('|'));
  check('six shards stay balanced within one item', Math.max(...shards.map((x) => x.length)) - Math.min(...shards.map((x) => x.length)) <= 1);
}

console.log('\n3. declared suite budget is read exactly as written');
{
  const root = mkdtempSync(join(tmpdir(), 'co-timeout-decl-'));
  try {
    mkdirSync(join(root, 'tests', 'standalone'), { recursive: true });
    const write = (name: string, body: string) => {
      writeFileSync(join(root, 'tests', 'standalone', name), body);
      return `tests/standalone/${name}`;
    };
    check('a valid declaration is returned', declaredTimeoutMs(write('ok.test.ts', '// test-timeout-ms: 300000\n'), root) === 300000);
    check('no declaration means null (the shared default applies)', declaredTimeoutMs(write('none.test.ts', 'export {};\n'), root) === null);
    check('a non-numeric value is ignored, never coerced', declaredTimeoutMs(write('nan.test.ts', '// test-timeout-ms: soon\n'), root) === null);
    check('trailing junk is ignored, never half-parsed', declaredTimeoutMs(write('junk.test.ts', '// test-timeout-ms: 300000ms\n'), root) === null);
    check('a negative value is ignored', declaredTimeoutMs(write('neg.test.ts', '// test-timeout-ms: -5\n'), root) === null);
    check('zero is returned as written so the wrapper can reject it as unusable', declaredTimeoutMs(write('zero.test.ts', '// test-timeout-ms: 0\n'), root) === 0);
    check('a declaration past the header window is not honoured',
      declaredTimeoutMs(write('late.test.ts', `${'// filler\n'.repeat(45)}// test-timeout-ms: 300000\n`), root) === null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('\n4. the process-heavy suite budget is explicit');
{
  const setStatus = declaredTimeoutMs('tests/standalone/set-status.test.ts');
  check('the process-heavy standalone suite declares a budget above 120s', setStatus !== null && setStatus > 120000, String(setStatus));
  check('the budget is not a blanket value (it stays below 10 minutes)', (setStatus ?? Infinity) < 600000);
}

console.log('\n5. a genuinely hung child still fails closed');
{
  const started = Date.now();
  const result = run(NODE, ['-e', 'setTimeout(() => {}, 60000)'], { timeout: 800, stdio: ['pipe', 'pipe', 'pipe'] });
  check('a child that outlives its timeout is killed and reported as a failure (null), not a pass', result === null);
  check('the kill happens at the timeout, not after the child finishes', Date.now() - started < 20000);
}
