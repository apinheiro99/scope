// tests/prerequisites/validation.test.ts — focused probe of the external tools the validation gates need (Taiga SCOPE
// Task #869). A missing tool must fail HERE with its name and remediation, never as an ambiguous downstream assertion
// in tests/visual. Checks: (0) a font covering lang=zh exists (fontconfig; zh fixtures need CJK glyphs); (1) `pdftotext -layout` is executable and extracts text from a PDF; (2) the Chromium that
// Playwright resolves launches. It never touches the operational DB. Nothing is mocked or skipped.
//
// Provisioning owners (see docs/ARCHITECTURE.md#operations-and-runtime): Incus -> incus_scope.yaml (poppler-utils); Docker -> app/Dockerfile
// (poppler-utils; Chromium from the Playwright base image); GitLab -> .gitlab-ci.yml (poppler-utils; Chromium via npm
// postinstall). Final GitLab stabilisation belongs to Task #905.
import { PROCESS_TIMEOUT_MS } from '../support/process-timeout.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { pass, fail, releaseSandbox } from '../helpers.mjs';

const check = (ok: boolean, what: string, detail = '') => (ok ? pass(what) : fail(`${what}${detail ? ` — ${detail}` : ''}`));

// A minimal one-page PDF whose only content is the text below (xref offsets are not needed: poppler rebuilds the table).
const WORD = 'PrerequisiteProbe';
const stream = `BT /F1 18 Tf 72 720 Td (${WORD}) Tj ET`;
const pdf = [
  '%PDF-1.4',
  '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
  '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
  `4 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj`,
  '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
  'trailer<</Root 1 0 R/Size 6>>',
  '%%EOF',
].join('\n');

const dir = mkdtempSync(join(tmpdir(), 'scope-prereq-'));
try {
  const file = join(dir, 'probe.pdf');
  writeFileSync(file, pdf);
  try {
    const text = execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8', timeout: 20000 });
    check(text.includes(WORD), 'pdftotext -layout is executable and extracts PDF text', `got ${JSON.stringify(text.slice(0, 60))}`);
  } catch (err: any) {
    fail(`pdftotext is missing or not runnable (${err.code ?? err.message}). Remediation: poppler-utils — Incus: incus_scope.yaml; Docker: app/Dockerfile; GitLab: .gitlab-ci.yml (owner: Task #905).`);
  }

  // CJK glyph capability (the two zh CV fixtures): ask fontconfig for ANY font that covers Chinese rather than naming a
  // package, so an equivalent font satisfies the contract. Chromium needs fontconfig anyway.
  try {
    const fonts = execFileSync('fc-list', [':lang=zh', 'family'], { encoding: 'utf8', timeout: 20000 }).split('\n').filter(Boolean);
    check(fonts.length > 0, `a CJK-capable font is available to fontconfig (${fonts[0] ?? 'none'})`,
      'no font covers lang=zh, so the zh CV fixtures would drop characters and fail the ATS gate. Remediation: a CJK font such as fonts-noto-cjk — Incus/GitLab: npx playwright install chromium --with-deps (GitLab owner: Task #905); Docker: the Playwright base image in app/Dockerfile');
  } catch (err: any) {
    fail(`fontconfig (fc-list) is not runnable (${err.code ?? err.message}), so CJK font capability cannot be verified. Remediation: install fontconfig and a CJK font (Incus/GitLab: playwright --with-deps, owner Task #905; Docker: base image).`);
  }

  try {
    const browser = await chromium.launch({ timeout: PROCESS_TIMEOUT_MS });
    try {
      const page = await browser.newPage();
      await page.setContent('<p>ok</p>');
      check((await page.textContent('p')) === 'ok', `Playwright Chromium launches (${browser.version()})`);
    } finally {
      await browser.close();
    }
  } catch (err: any) {
    fail(`Playwright Chromium does not launch (${String(err.message).split('\n')[0]}). Remediation: npx playwright install chromium --with-deps (Docker image bundles it; owner for GitLab: Task #905).`);
  }
} finally {
  releaseSandbox(dir);
}
