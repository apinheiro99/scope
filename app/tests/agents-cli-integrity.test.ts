// tests/agents-cli-integrity.test.ts — CODEX.md wrapper integrity and VERSION semver format.
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { pass, fail, fileExists, ROOT } from './helpers.mjs';

// Local to this suite (mirrors test-all.mjs's own readFile helper): reads a
// file relative to ROOT, transparently following a one-line "../relative/path"
// symlink-style redirect content if present.
function readFile(path) {
  const fullPath = join(ROOT, path);
  let content = readFileSync(fullPath, 'utf-8');
  if (content.trim().startsWith('..') && content.trim().split('\n').length === 1) {
    const target = join(dirname(fullPath), content.trim());
    if (existsSync(target)) {
      content = readFileSync(target, 'utf-8');
    }
  }
  return content;
}

// ── 11. CLI WRAPPER FILE INTEGRITY ──────────────────────────

console.log('\n11. CLI wrapper file integrity');

const cliWrappers = ['CODEX.md'];
for (const f of cliWrappers) {
  if (!fileExists(f)) {
    fail(`Missing CLI wrapper: ${f}`);
    continue;
  }
  const content = readFile(f);
  if (content.includes('AGENTS.md')) {
    pass(`${f} references AGENTS.md`);
  } else {
    fail(`${f} does NOT reference AGENTS.md`);
  }
}
const codexWrapper = fileExists('CODEX.md') ? readFile('CODEX.md') : '';
if (/^@(?:\.\/)?AGENTS\.md/m.test(codexWrapper)) {
  pass('CODEX.md imports AGENTS.md as a thin wrapper');
} else {
  fail('CODEX.md is not a thin AGENTS.md wrapper');
}

const codexGuideDoc = fileExists('docs/ARCHITECTURE.md') ? readFile('docs/ARCHITECTURE.md') : '';
if (
  /AGENTS\.md/.test(codexGuideDoc) &&
  /CODEX\.md/.test(codexGuideDoc) &&
  /codex exec/.test(codexGuideDoc) &&
  /Codex/i.test(codexGuideDoc)
) {
  pass('docs/ARCHITECTURE.md is a complete Codex guide');
} else {
  fail('docs/ARCHITECTURE.md is missing required content');
}

console.log('\n12c. Codex documentation guidance');

const setupDoc = readFile('docs/ARCHITECTURE.md');
if (
  /codex exec/.test(setupDoc) &&
  /Codex/i.test(setupDoc) &&
  /(slash commands?.*not guaranteed|plain language|prompt)/i.test(setupDoc)
) {
  pass('docs/ARCHITECTURE.md explains the Codex invocation model');
} else {
  fail('docs/ARCHITECTURE.md is missing Codex invocation guidance');
}

// ── 14. VERSION FILE ─────────────────────────────────────────────

console.log('\n14. Version file');

if (fileExists('VERSION')) {
  // VERSION may carry a release-please marker, e.g. "1.9.0 # x-release-please-version".
  // Validate the first whitespace-delimited token, (release-please marker tolerated).
  const version = readFile('VERSION').trim().split(/\s+/)[0];
  if (/^\d+\.\d+\.\d+$/.test(version)) {
    pass(`VERSION is valid semver: ${version}`);
  } else {
    fail(`VERSION is not valid semver: "${version}"`);
  }
} else {
  fail('VERSION file missing');
}

