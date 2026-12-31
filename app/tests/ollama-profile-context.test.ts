// tests/ollama-profile-context.test.ts — Ollama receives both profile sources (#2488).
//
// Run the real CLI from an isolated fixture root and capture its request with a
// mock Ollama server. This proves profile content reaches the model without
// touching a contributor's local SCOPE data.
import { PROCESS_TIMEOUT_MS } from './support/process-timeout.ts';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pass, fail, NODE, ROOT, createSandbox, releaseSandbox, sweepOrphanSandboxes } from './helpers.mjs';

console.log('\nollama-eval — includes profile.yml and _profile.md in model context (#2488)');

// Legacy ROOT-based sandboxes from before this fixture moved to os.tmpdir();
// harmless no-op once none remain.
sweepOrphanSandboxes([{ dir: ROOT, prefix: '.tmp-script-test-ollama-profile-context-' }]);

const fixtureRoot = createSandbox('scope-ollama-profile-context-');
// Node's module resolution walks UP from a script's directory to find
// node_modules — that only reached ROOT/node_modules by accident while this
// fixture lived inside ROOT. Now it's under os.tmpdir(), so js-yaml (etc.)
// needs a node_modules reachable from inside the fixture too.
if (existsSync(join(ROOT, 'node_modules'))) {
  symlinkSync(join(ROOT, 'node_modules'), join(fixtureRoot, 'node_modules'), 'dir');
}
// Copy a file and, transitively, every relative module it imports. A hand-kept
// list went stale each time an evaluator dependency gained an import (e.g.
// lib/clock-port.mjs via report-reservation-store.mjs) and the CLI then died
// at import time inside the fixture.
const copied = new Set<string>();
const IMPORT_SPEC = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const copyIntoFixture = (relativePath: string): void => {
  if (copied.has(relativePath)) return;
  copied.add(relativePath);
  const source = join(ROOT, relativePath);
  const destination = join(fixtureRoot, relativePath);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  if (!/\.(?:mjs|ts)$/.test(relativePath)) return;
  for (const match of readFileSync(source, 'utf8').matchAll(IMPORT_SPEC)) {
    copyIntoFixture(relative(ROOT, resolve(dirname(source), match[1])));
  }
};

for (const relativePath of [
  'src/cli/eval/ollama.ts',
  'src/reports/reserve-number.mjs',
  'tracker-aliases.json', // read at runtime, not imported
]) {
  copyIntoFixture(relativePath);
}

mkdirSync(join(fixtureRoot, 'config'), { recursive: true });
mkdirSync(join(fixtureRoot, 'modes'), { recursive: true });
writeFileSync(join(fixtureRoot, 'config', 'profile.yml'), [
  'language:',
  '  output: en',
  'north_star: PROFILE_YML_SENTINEL_REMOTE_ONLY',
  '',
].join('\n'));
writeFileSync(join(fixtureRoot, 'modes', '_profile.md'), 'PROFILE_MD_SENTINEL_REMOTE_ONLY\n');
writeFileSync(join(fixtureRoot, 'modes', '_shared.md'), 'SHARED CONTEXT\n');
writeFileSync(join(fixtureRoot, 'modes', 'oferta.md'), 'EVALUATION MODE\n');
writeFileSync(join(fixtureRoot, 'cv.md'), 'CANDIDATE CV\n');

let capturedSystemPrompt = '';
const responseText = [
  'Evaluation complete.',
  '---SCORE_SUMMARY---',
  'COMPANY: Example',
  'ROLE: Engineer',
  'SCORE: 4.0',
  'ARCHETYPE: Builder',
  'LEGITIMACY: High Confidence',
  '---END_SUMMARY---',
].join('\n');

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk: Buffer) => { raw += chunk; });
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: [] }));
      return;
    }

    try {
      const body = JSON.parse(raw);
      capturedSystemPrompt = body.messages?.find((message: { role: string; content: string }) => message.role === 'system')?.content ?? '';
    } catch {
      capturedSystemPrompt = '';
    }

    if (req.url === '/api/chat') {
      res.end(JSON.stringify({
        message: { role: 'assistant', content: responseText },
        prompt_eval_count: 10,
        eval_count: 5,
      }));
    } else {
      res.end(JSON.stringify({
        choices: [{ message: { content: responseText } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }));
    }
  });
});

try {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  const result = await new Promise<{ error: Error | null; stdout: string; stderr: string }>((done) => {
    execFile(
      NODE,
      [join(fixtureRoot, 'src/cli/eval/ollama.ts'), '--url', `http://127.0.0.1:${port}`, '--no-save', 'On-site role.'],
      { timeout: PROCESS_TIMEOUT_MS },
      (error, stdout, stderr) => done({ error, stdout, stderr }),
    );
  });

  if (result.error) {
    fail(`Ollama fixture run failed: ${(result.stderr || result.error.message).trim().split('\n').pop()}`);
  } else {
    pass('runs the real Ollama evaluator against the isolated mock server');
  }

  if (capturedSystemPrompt.includes('PROFILE_YML_SENTINEL_REMOTE_ONLY')) {
    pass('sends config/profile.yml content to Ollama');
  } else {
    fail('config/profile.yml content is missing from the Ollama system prompt');
  }

  if (capturedSystemPrompt.includes('PROFILE_MD_SENTINEL_REMOTE_ONLY')) {
    pass('sends modes/_profile.md content to Ollama');
  } else {
    fail('modes/_profile.md content is missing from the Ollama system prompt');
  }
} finally {
  await new Promise((done) => server.close(done));
  releaseSandbox(fixtureRoot);
}
