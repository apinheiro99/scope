import { readFileSync } from 'node:fs';
import { buildEvidence } from '../src/retrieval-evidence.ts';
import { buildLadderDeps } from '../src/retrieval-retry-run.ts';
import { pass, fail } from './helpers.mjs';

const check = (ok: boolean, what: string) => ok ? pass(what) : fail(what);
const policy = {
  httpTimeoutMs: 1000,
  browserTimeoutMs: 1000,
  browserHydrationMs: 0,
} as any;

const heavy = buildLadderDeps(policy, true, 'heavy');
check(heavy.executors.map((e) => e.stage).join(',') === 'webkit', 'Heavy Retrieval owns only the expensive rendered-DOM WebKit fallback');

const renderedAmbiguous = buildEvidence({ stage: 'webkit', outcome: 'unverifiable', reason: 'empty_document' });
const renderedSettled = buildEvidence({ stage: 'webkit', outcome: 'verified', reason: 'title_match' });
const cheapAmbiguous = buildEvidence({ stage: 'http', outcome: 'unverifiable', reason: 'empty_document' });
check(renderedAmbiguous.needsVision === true, 'vision is eligible only after rendered DOM is genuinely inconclusive');
check(renderedSettled.needsVision === false && cheapAmbiguous.needsVision === false, 'vision is never requested after a settled rendered result or before browser exhaustion');

const executors = readFileSync(new URL('../src/retrieval-executors.ts', import.meta.url), 'utf8');
const run = readFileSync(new URL('../src/retrieval-retry-run.ts', import.meta.url), 'utf8');
check(!/\.screenshot\s*\(|writeFile\s*\(|mkdtemp|tmpdir\s*\(/.test(executors + run), 'Heavy Retrieval keeps rendered DOM in memory and creates no screenshot/temp artifact to leak');
