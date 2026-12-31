// tests/data-contract-and-pdf-render.test.ts — the data-contract validation
// suite (system/user file tracking, skill-entrypoint git-index integrity,
// untrusted-content coverage,
// plugin.json mirror, Dockerfile/package.json playwright version pinning,
// batch-runner.sh min-score gate ordering), personal-data and absolute-path
// leak checks (git grep over tracked files), and PDF render wait-condition +
// section-order + manifest-path + page-CSS + temp-file-cleanup checks.
//
// Extracted from the former monolithic test harness (Taiga SCOPE Story #2 / Task #14).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, copyFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { pass, fail, warn, run, rmSync, fileExists, ROOT } from './helpers.mjs';

// Local to this suite: reads a
// file relative to ROOT, transparently following a one-line "../relative/path"
// symlink-style redirect content if present.
function readFile(path: string) {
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

// ── 5. DATA CONTRACT ────────────────────────────────────────────

console.log('\n5. Data contract validation');

// Check system files exist
const systemFiles = [
  'CODEX.md', 'VERSION', 'docs/ARCHITECTURE.md',
  'modes/_shared.md', 'modes/_profile.template.md',
  'modes/oferta.md', 'modes/pdf.md', 'modes/scan.md',
  'modes/heuristics/recruiter-side.md',
  'templates/states.yml', 'templates/cv-template.html',
];

for (const f of systemFiles) {
  if (fileExists(f)) {
    pass(`System file exists: ${f}`);
  } else {
    fail(`Missing system file: ${f}`);
  }
}

// Untrusted-external-content directive coverage: every mode that
// ingests raw external text must reference the canonical AGENTS.md rule, or
// a new/edited mode can silently lose it with no signal until it's exploited.
{
  const untrusted = spawnSync(process.execPath, [join(ROOT, 'scripts/validation/validate-untrusted-content-coverage.ts')], {
    cwd: ROOT,
    encoding: 'utf-8',
  });
  if (untrusted.status === 0) {
    pass('canonical untrusted-external-content directive is present and referenced by every ingesting mode');
  } else {
    fail(`Untrusted-content directive coverage gap:\n${(untrusted.stderr || untrusted.stdout || '').trim()}`);
  }
}

// The Dockerfile pins playwright twice — the FROM base image tag (bundled
// Chromium) and the --save-exact npm install — so the npm package matches
// the browser the container ships. Nothing enforced either pin against
// package.json's own playwright version, so this keeps all three in sync
// going forward instead of relying on whoever next reads the Dockerfile.
{
  const pkgPlaywright = JSON.parse(readFile('package.json')).dependencies?.playwright;
  const dockerfile = readFile('Dockerfile');
  const dockerfileLine2 = dockerfile.split(/\r?\n/, 3)[1] ?? '';
  const fromPinMatch = dockerfile.match(/^FROM mcr\.microsoft\.com\/playwright:v([\d.]+)-/m);
  const runPinMatch = dockerfile.match(/--save-exact playwright@([\d.]+)/);
  const commentPinMatch = dockerfileLine2.match(/matches playwright@([\d.]+) in package\.json/);
  if (!pkgPlaywright) {
    fail('package.json missing dependencies.playwright — cannot check Dockerfile pins against it');
  } else {
    if (!fromPinMatch) {
      fail('Dockerfile missing the expected "FROM mcr.microsoft.com/playwright:vX-<distro>" base image line');
    } else if (fromPinMatch[1] !== pkgPlaywright) {
      fail(`Dockerfile's FROM base image is playwright@${fromPinMatch[1]} but package.json depends on playwright@${pkgPlaywright} — bump the base image tag`);
    } else {
      pass(`Dockerfile's FROM base image (${fromPinMatch[1]}) matches package.json`);
    }
    if (!runPinMatch) {
      fail('Dockerfile missing the expected "--save-exact playwright@X" RUN line');
    } else if (runPinMatch[1] !== pkgPlaywright) {
      fail(`Dockerfile pins playwright@${runPinMatch[1]} but package.json depends on playwright@${pkgPlaywright} — bump the Dockerfile's --save-exact pin`);
    } else {
      pass(`Dockerfile's playwright pin (${runPinMatch[1]}) matches package.json`);
    }
    if (commentPinMatch && commentPinMatch[1] !== pkgPlaywright) {
      fail(`Dockerfile's line-2 comment claims playwright@${commentPinMatch[1]} but package.json depends on playwright@${pkgPlaywright} — update the comment`);
    } else if (commentPinMatch) {
      pass('Dockerfile\'s line-2 comment version matches package.json');
    }
  }
}

// Personal files live in the private repository (SCOPE_PRIVATE_DIR): here they must be
// neither tracked nor stageable by a reflexive `git add .`.
const userFiles = [
  'cv.md', 'config/profile.yml', 'modes/_profile.md', 'portals.yml', 'voice-dna.md',
];
for (const f of userFiles) {
  const tracked = run('git', ['ls-files', f]);
  const ignored = run('git', ['check-ignore', '--no-index', f]);
  if (tracked === '' && ignored) {
    pass(`User file is untracked and git-ignored: ${f}`);
  } else {
    fail(`User file must be untracked and git-ignored: ${f}`);
  }
}

const batchRunnerSource = readFile('batch/batch-runner.sh');
// Match any update_state entrypoint (bare, _retrying, _unlocked) so this asserts
// the gate's ordering rather than one spelling of the call.
const SKIPPED_STATE_WRITE = /update_state(?:_retrying|_unlocked)? "\$id" "\$url" "skipped"/;
const COMPLETED_STATE_WRITE = /update_state(?:_retrying|_unlocked)? "\$id" "\$url" "completed"/;
const minScoreSkipIndex = batchRunnerSource.search(SKIPPED_STATE_WRITE);
let minScoreReturnIndex = -1;
let completedStateIndex = -1;
if (minScoreSkipIndex !== -1) {
  minScoreReturnIndex = batchRunnerSource.indexOf('return 0', minScoreSkipIndex);
  const completedOffset = batchRunnerSource.slice(minScoreSkipIndex).search(COMPLETED_STATE_WRITE);
  completedStateIndex = completedOffset === -1 ? -1 : minScoreSkipIndex + completedOffset;
}
if (
  minScoreSkipIndex !== -1 &&
  minScoreReturnIndex !== -1 &&
  completedStateIndex !== -1 &&
  minScoreSkipIndex < minScoreReturnIndex &&
  minScoreReturnIndex < completedStateIndex
) {
  pass('Batch min-score gate returns before completed state update');
} else {
  fail('Batch min-score gate can fall through to completed state update');
}

if (/if \[\[ "\$status" == "completed" \|\| "\$status" == "skipped" \]\]/.test(batchRunnerSource)) {
  pass('Batch resume treats min-score skipped offers as terminal');
} else {
  fail('Batch resume can reprocess min-score skipped offers');
}

if (/local total=0 completed=0 skipped=0 failed=0 pending=0/.test(batchRunnerSource) &&
    /skipped\) skipped=\$\(\(skipped \+ 1\)\)/.test(batchRunnerSource) &&
    /Completed: \$completed \| Skipped: \$skipped \| Failed: \$failed \| Pending: \$pending/.test(batchRunnerSource)) {
  pass('Batch summary reports skipped offers separately from pending');
} else {
  fail('Batch summary can misreport skipped offers as pending');
}

if (!/\bbc\b/.test(batchRunnerSource)) {
  pass('Batch runner does not depend on bc for score arithmetic');
} else {
  fail('Batch runner still depends on bc for score arithmetic');
}

if (
  !/awk "BEGIN\{[^"]*\$MIN_SCORE/.test(batchRunnerSource) &&
  !/awk "BEGIN\{[^"]*\$score/.test(batchRunnerSource) &&
  !/awk "BEGIN\{[^"]*\$sscore/.test(batchRunnerSource) &&
  /awk -v score="\$score" -v min="\$MIN_SCORE"/.test(batchRunnerSource)
) {
  pass('Batch runner passes score values to awk via -v');
} else {
  fail('Batch runner interpolates score values into awk programs');
}

// ── 7. ABSOLUTE PATH CHECK ──────────────────────────────────────

console.log('\n7. Absolute path check');

// Same git grep approach: only scans tracked files. Untracked AI tool
// outputs, local debate artifacts, etc. can't false-positive here.
const absPathRaw = run(
  'git',
  ['grep', '-n', '/Users/', '--', '*.mjs', '*.sh', '*.md', '*.go', '*.yml'],
  { stdio: ['pipe', 'pipe', 'ignore'] }
);
// The old shell pipeline's `grep -v` exclusions, now as a JS filter.
// 'tests/' is exempt: the extracted suites (Taiga SCOPE Story #2 / Task #14)
// inherit literal fixture strings verbatim (e.g. this file's own '/Users/' grep pattern).
const ABS_PATH_EXCLUDE = ['README.md', 'LICENSE', 'CLAUDE.md', 'tests/'];
const absPathLines = (absPathRaw || '')
  .split('\n')
  .filter(Boolean)
  .filter(line => !ABS_PATH_EXCLUDE.some(x => line.includes(x)));
if (absPathLines.length === 0) {
  pass('No absolute paths in code files');
} else {
  for (const line of absPathLines) {
    fail(`Absolute path: ${line.slice(0, 100)}`);
  }
}

// ── 7b. PDF RENDER WAIT CONDITION ───────────────────────────────

console.log('\n7b. PDF render wait condition');

const generatePdfScript = readFile('src/cv/pdf.ts');
if (/waitUntil:\s*['"]load['"]/.test(generatePdfScript)) {
  pass('generate-pdf waits for load before rendering');
} else {
  fail('generate-pdf does not wait for load before rendering');
}
if (!/waitUntil:\s*['"]networkidle['"]/.test(generatePdfScript)) {
  pass('generate-pdf does not wait for networkidle');
} else {
  fail('generate-pdf still waits for networkidle');
}

function extractRenderHtmlToPdfOptions(source) {
  const call = /renderHtmlToPdf\s*\(\s*html\s*,\s*outputPath\s*,/g.exec(source);
  if (!call) return '';
  const objectStart = source.indexOf('{', call.index + call[0].length);
  if (objectStart === -1) return '';

  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = objectStart; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(objectStart + 1, i);
    }
  }
  return '';
}

const renderHtmlToPdfOptions = extractRenderHtmlToPdfOptions(generatePdfScript);
if (renderHtmlToPdfOptions && /\breportNum\b/.test(renderHtmlToPdfOptions) && /\binputPath\b/.test(renderHtmlToPdfOptions)) {
  pass('generate-pdf threads reportNum/inputPath into renderHtmlToPdf');
} else {
  fail('generate-pdf does not pass reportNum/inputPath into renderHtmlToPdf');
}
const nestedRenderOptions = extractRenderHtmlToPdfOptions('return renderHtmlToPdf(html, outputPath, { format, metadata: { reportNum, inputPath } });');
if (/\breportNum\b/.test(nestedRenderOptions) && /\binputPath\b/.test(nestedRenderOptions)) {
  pass('generate-pdf renderHtmlToPdf option matcher handles nested object literals');
} else {
  fail('generate-pdf renderHtmlToPdf option matcher fails on nested object literals');
}
if (generatePdfScript.includes('opts.reportNum') && generatePdfScript.includes('opts.inputPath')) {
  pass('renderHtmlToPdf reads manifest metadata from opts');
} else {
  fail('renderHtmlToPdf does not read manifest metadata from opts');
}

if (generatePdfScript.includes('--allow-reorder')) {
  pass('generate-pdf documents --allow-reorder in its usage strings');
} else {
  fail('generate-pdf is missing --allow-reorder from its usage strings');
}

try {
  const { validateCvSectionOrder } = await import(pathToFileURL(join(ROOT, 'src/cv/pdf.ts')).href);
  const cvMarkdown = '# Education\ntext\n# Work Experience\ntext\n# Projects\ntext';
  const reorderedHtml = '<div class="section-title">Projects</div><div class="section-title">Education</div>';

  let threw = false;
  try {
    validateCvSectionOrder(reorderedHtml, cvMarkdown);
  } catch {
    threw = true;
  }
  if (threw) {
    pass('validateCvSectionOrder throws on a reordered CV by default (--allow-reorder unset)');
  } else {
    fail('validateCvSectionOrder should throw by default when section order diverges from cv.md');
  }

  const originalWarn = console.warn;
  let warned = false;
  console.warn = () => { warned = true; };
  let threwWithFlag = false;
  try {
    validateCvSectionOrder(reorderedHtml, cvMarkdown, { allowReorder: true });
  } catch {
    threwWithFlag = true;
  } finally {
    console.warn = originalWarn;
  }
  if (!threwWithFlag && warned) {
    pass('validateCvSectionOrder({ allowReorder: true }) warns instead of throwing on a reordered CV');
  } else {
    fail('validateCvSectionOrder({ allowReorder: true }) should warn, not throw, and should not silently do neither');
  }
} catch (e) {
  fail(`validateCvSectionOrder allowReorder tests crashed: ${e.message}`);
}
try {
  const { workspaceRelativeManifestPath, injectPrintPageCss } = await import(pathToFileURL(join(ROOT, 'src/cv/pdf.ts')).href);
  const insideHtmlPath = join(ROOT, 'templates', 'cv-template.html');
  const outsideHtmlPath = join(dirname(ROOT), 'outside-cv-template.html');

  if (workspaceRelativeManifestPath(insideHtmlPath) === 'templates/cv-template.html') {
    pass('PDF manifest records repo-local source HTML paths');
  } else {
    fail('PDF manifest does not normalize repo-local source HTML paths');
  }

  if (workspaceRelativeManifestPath('') === '' && workspaceRelativeManifestPath(outsideHtmlPath) === '') {
    pass('PDF manifest leaves HTML column blank when source HTML is missing or outside the repo');
  } else {
    fail('PDF manifest mishandles missing or external source HTML paths');
  }

  const injectedPageCss = injectPrintPageCss('<html><head><title>CV</title></head><body></body></html>', 'letter');
  if (
    injectedPageCss.includes('@page { size: Letter; margin: var(--page-margin, 0.6in); }') &&
    injectedPageCss.indexOf('scope-page-setup') < injectedPageCss.indexOf('</head>')
  ) {
    pass('PDF renderer injects CSS page size and margins before rendering');
  } else {
    fail('PDF renderer does not inject CSS page size/margins into the document head');
  }

  const mixedCasePageCss = injectPrintPageCss('<html><head></head><body></body></html>', 'Letter');
  if (mixedCasePageCss.includes('@page { size: Letter; margin: var(--page-margin, 0.6in); }')) {
    pass('PDF renderer treats page format case-insensitively');
  } else {
    fail('PDF renderer falls back to A4 for mixed-case letter format');
  }

  const doctypeNoHead = injectPrintPageCss('<!doctype html><html lang="en"><body></body></html>');
  if (
    doctypeNoHead.startsWith('<!doctype html>') &&
    doctypeNoHead.includes('<html lang="en">\n<head>\n<style id="scope-page-setup">') &&
    doctypeNoHead.indexOf('<head>') < doctypeNoHead.indexOf('<body>')
  ) {
    pass('PDF renderer preserves doctype when injecting page CSS into full HTML without head');
  } else {
    fail('PDF renderer may insert page CSS before doctype for full HTML without head');
  }

  const fragmentPageCss = injectPrintPageCss('<section>CV</section>');
  if (fragmentPageCss.startsWith('<style id="scope-page-setup">')) {
    pass('PDF renderer still prepends page CSS for HTML fragments');
  } else {
    fail('PDF renderer no longer handles HTML fragments with fallback CSS injection');
  }

  if (
    generatePdfScript.includes('preferCSSPageSize: true') &&
    generatePdfScript.includes("right: '0'") &&
    generatePdfScript.includes('injectPrintPageCss(html, format)') &&
    !/page\.pdf\(\{\s*format:/s.test(generatePdfScript)
  ) {
    pass('PDF renderer uses CSS @page margins instead of Playwright margins');
  } else {
    fail('PDF renderer may clip right-aligned content by ignoring CSS page sizing (#1341)');
  }
} catch (e) {
  fail(`PDF manifest path helper test crashed: ${e.message}`);
}

console.log('\n7b2. PDF renderer temporary-file cleanup');

try {
  const { renderHtmlToPdf } = await import(pathToFileURL(join(ROOT, 'src/cv/pdf.ts')).href);
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'scope-pdf-cleanup-launch-'));
  const launchError = new Error('injected browser launch failure');
  let caught;
  try {
    await renderHtmlToPdf('<html><body>PII_MARKER@example.com</body></html>', join(fixtureRoot, 'cv.pdf'), {
      baseDir: fixtureRoot,
      launchBrowser: async () => { throw launchError; },
    });
  } catch (error) {
    caught = error;
  }
  const leftovers = readdirSync(fixtureRoot)
    .filter((name) => name.startsWith('.scope-render-'));
  if (caught === launchError && leftovers.length === 0) {
    pass('PDF renderer removes temporary HTML when Chromium launch fails');
  } else {
    fail(`PDF renderer leaked temporary HTML after launch failure: ${leftovers.join(', ')}`);
  }
  rmSync(fixtureRoot, { recursive: true, force: true });
} catch (error) {
  fail(`PDF renderer launch-cleanup test crashed: ${error.message}`);
}

try {
  const { renderHtmlToPdf } = await import(pathToFileURL(join(ROOT, 'src/cv/pdf.ts')).href);
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'scope-pdf-cleanup-page-'));
  const pageError = new Error('injected newPage failure');
  let closeCalls = 0;
  let caught;
  try {
    await renderHtmlToPdf('<html><body>PRIVATE_CV_MARKER</body></html>', join(fixtureRoot, 'cv.pdf'), {
      baseDir: fixtureRoot,
      launchBrowser: async () => ({
        newPage: async () => { throw pageError; },
        close: async () => { closeCalls += 1; },
      }),
    });
  } catch (error) {
    caught = error;
  }
  const leftovers = readdirSync(fixtureRoot)
    .filter((name) => name.startsWith('.scope-render-'));
  if (caught === pageError && closeCalls === 1 && leftovers.length === 0) {
    pass('PDF renderer closes Chromium and removes temporary HTML after launch');
  } else {
    fail(`PDF renderer post-launch cleanup mismatch: close=${closeCalls}, temp=${leftovers.join(', ')}`);
  }
  rmSync(fixtureRoot, { recursive: true, force: true });
} catch (error) {
  fail(`PDF renderer post-launch cleanup test crashed: ${error.message}`);
}

