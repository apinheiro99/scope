// tests/modes-posting-queue.test.ts — Taiga SCOPE Issue #260 (Epic #186): the agent modes must not tell the agent to
// read or write the retired data/pipeline.md; they document node src/queue/index.ts as the canonical way to read and move the
// posting queue, and no markdown file is resurrected as state or interface.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail, ROOT } from './helpers.mjs';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const modesDir = join(ROOT, 'modes');
const files: string[] = [];
for (const e of readdirSync(modesDir, { withFileTypes: true })) {
  if (e.isDirectory()) for (const f of readdirSync(join(modesDir, e.name))) if (f.endsWith('.md')) files.push(join(modesDir, e.name, f));
  else if (e.name.endsWith('.md')) files.push(join(modesDir, e.name));
}

// A line may name the retired file only to say it is retired / not to be used (the pointer notice and the mode intro).
const allowed = /retired|not a markdown file|do not create or edit a pipeline file/i;
const offenders = files.flatMap((f) => readFileSync(f, 'utf8').split('\n').map((l, i) => ({ f, i, l })).filter(({ l }) => /data\/pipeline\.md/.test(l) && !allowed.test(l)).map(({ f, i }) => `${f.replace(ROOT + '/', '')}:${i + 1}`));
check(offenders.length === 0, `no mode instructs the agent to use data/pipeline.md (${offenders.slice(0, 5).join(', ') || 'none'})`);

const pipeline = readFileSync(join(modesDir, 'pipeline.md'), 'utf8');
check(['node src/queue/index.ts list', 'node src/queue/index.ts mark', 'node src/queue/index.ts add', 'GET http://localhost:4310/postings'].every((c) => pipeline.includes(c)), 'modes/pipeline.md documents the canonical commands (list, mark, add, API)');
check(!/^- \[ \] https?:/m.test(pipeline) && !pipeline.includes('## Pending\n- [ ]'), 'modes/pipeline.md no longer teaches the markdown line format');

const mirrors = readdirSync(modesDir, { withFileTypes: true }).filter((e) => e.isDirectory() && readdirSync(join(modesDir, e.name)).includes('pipeline.md')).map((e) => join(modesDir, e.name, 'pipeline.md'));
check(mirrors.length > 0 && mirrors.every((f) => readFileSync(f, 'utf8').includes('node src/queue/index.ts list')), `all ${mirrors.length} language pipeline mirrors point at the canonical queue commands`);

for (const f of ['scan.md', 'oferta.md', 'auto-pipeline.md', 'discover.md']) {
  check(readFileSync(join(modesDir, f), 'utf8').includes('node src/queue/index.ts'), `modes/${f} uses node src/queue/index.ts where it used the pipeline file`);
}
