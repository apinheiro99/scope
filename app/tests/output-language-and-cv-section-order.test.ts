// tests/output-language-and-cv-section-order.test.ts — the output-language
// contract (language.output vs modes_dir separation, batch-prompt wiring,
// #1771 CRLF-tolerant doc reads) and the language-aware CV section-order
// guard (Polish header aliasing, sectionKey resolution, allowReorder).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { basename, dirname, join } from 'path';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { pathToFileURL } from 'url';
import { pass, fail, warn, rmSync, ROOT } from './helpers.mjs';

// Local to this suite (mirrors test-all.mjs's own helpers): reads a file
// relative to ROOT, following a one-line "../relative/path" redirect if
// present, then normalizes CRLF -> LF (#1771) for doc-content regex reads.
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
const normalizeEol = (text) => text.replace(/\r\n/g, '\n');
const readTextLF = (path) => normalizeEol(readFile(path));
const generatePdfScript = readFile('src/cv/pdf.ts');

// ── 7d. OUTPUT LANGUAGE CONTRACT ─────────────────────────────────

console.log('\n7d. Output language contract');

const profileExample = readTextLF('config/profile.example.yml');
const batchPrompt = readTextLF('batch/batch-prompt.md');

if (/language:\s*\n(?:\s*#.*\n)*\s*output:\s*["']?en["']?/.test(profileExample)) {
  pass('profile.example.yml documents language.output default');
} else {
  fail('profile.example.yml is missing language.output default');
}

// Regression guard (#1771): doc assertions must survive CRLF checkouts
// (Windows core.autocrlf=true). Exercises the real read path: a CRLF fixture
// is written to disk and read back through readTextLF, so stripping the
// normalization out of readTextLF fails this check on every platform. The
// fixture lives under ROOT because readFile resolves ROOT-relative paths.
try {
  const crlfGuardTmp = mkdtempSync(join(ROOT, 'crlf-guard-'));
  try {
    writeFileSync(
      join(crlfGuardTmp, 'crlf-fixture.md'),
      'language:\r\n  # Output language for human-facing prose\r\n  output: en\r\n\r\nWrite HTML to `output/cv-x.html`\r\n\r\n```bash\r\nnode src/cv/pdf.ts \\\r\n  output/cv-x.html \\\r\n  output/cv-x.pdf\r\n```\r\n'
    );
    const crlfGuardContent = readTextLF(`${basename(crlfGuardTmp)}/crlf-fixture.md`);
    if (
      !crlfGuardContent.includes('\r') &&
      /language:\s*\n(?:\s*#.*\n)*\s*output:\s*["']?en["']?/.test(crlfGuardContent) &&
      crlfGuardContent.match(/node src\/cv\/pdf\.ts \\\n\s+([^\s\\]+) \\/)?.[1] === 'output/cv-x.html'
    ) {
      pass('doc assertions tolerate CRLF checkouts via readTextLF normalization');
    } else {
      fail('doc assertions break on CRLF checkouts — readTextLF normalization regressed');
    }
  } finally {
    rmSync(crlfGuardTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`CRLF regression guard crashed: ${e.message}`);
}

const marketModeDocs = [
];

const outputRequestSwitchesMarketMode = (text) => text.split('\n').some((line) =>
  /asks? for (German|French|Arabic|Japanese|Turkish) output/i.test(line) &&
  /(?:switch(?:es|ing)?|use|read from)[^\n]*(?:language\.modes_dir|modes\/(?:de|fr|ar|ja|tr))/i.test(line)
);

const validOutputLanguageGuidance = 'If the user asks for French output, set language.output to fr.';
const invalidOutputLanguageGuidance = 'If the user asks for French output, switch to language.modes_dir: modes/fr.';
if (
  !outputRequestSwitchesMarketMode(validOutputLanguageGuidance) &&
  outputRequestSwitchesMarketMode(invalidOutputLanguageGuidance)
) {
  pass('output-language mentions do not imply a market-mode switch');
} else {
  fail('output-language mentions are incorrectly treated as market-mode switches');
}

for (const [docName, docText] of marketModeDocs) {
  if (outputRequestSwitchesMarketMode(docText)) {
    fail(`${docName} treats output-language requests as market-mode selection`);
  } else {
    pass(`${docName} keeps output language separate from market-mode selection`);
  }
}

if (/Language Rule/i.test(batchPrompt) && /language\.output/.test(batchPrompt) && /write all human-facing output/i.test(batchPrompt)) {
  pass('batch prompt honors language.output for worker prose');
} else {
  fail('batch prompt does not honor language.output for worker prose');
}

const batchEvaluationInputs = batchPrompt.match(/### Step 2 \u2014 Evaluate A-G([\s\S]*?)#### Step 0 \u2014 Archetype Detection/)?.[1] ?? '';
if (/`llms\.txt`/.test(batchEvaluationInputs)) {
  pass('batch evaluation step loads llms.txt');
} else {
  fail('batch evaluation step does not load llms.txt');
}

if (/Canonical base language:\s*English\./.test(batchPrompt)) {
  pass('batch prompt uses an English canonical base');
} else {
  fail('batch prompt canonical base is not English');
}

if (!/Antes de interpretar|clasifica el|salario p\u00fablico|promesa contractual/i.test(batchPrompt)) {
  pass('batch prompt keeps system instructions in its canonical English base');
} else {
  fail('batch prompt contains Spanish system instructions despite its English canonical base');
}

const batchHtmlWritePath = batchPrompt.match(/Write HTML to `([^`]+)`/)?.[1];
const batchPdfInputPath = batchPrompt.match(/node src\/cv\/pdf\.ts \\\n\s+([^\s\\]+) \\/)?.[1];
if (batchHtmlWritePath && batchHtmlWritePath === batchPdfInputPath) {
  pass('batch prompt renders the HTML path it writes');
} else {
  fail(`batch prompt HTML path mismatch: writes ${batchHtmlWritePath ?? 'unknown'}, renders ${batchPdfInputPath ?? 'unknown'}`);
}

const batchFinalJson = batchPrompt.match(/### Step 6 \u2014 Final JSON([\s\S]*?)\n---/)?.[1] ?? '';
if (
  /JSON\.stringify|JSON serializer/i.test(batchFinalJson) &&
  /"pdf":\s*\{pdf_path_json_string_or_null\}/.test(batchFinalJson) &&
  /dynamic string[\s\S]{0,160}escap/i.test(batchFinalJson)
) {
  pass('batch final JSON preserves native types and escapes dynamic strings');
} else {
  fail('batch final JSON does not require typed, escaped serialization');
}

const batchTrackerStep = batchPrompt.match(/### Step 5 \u2014 Tracker TSV Line[\s\S]*?### Step 6 \u2014 Final JSON/)?.[0] ?? '';
if (/\{\{REPORT_NUM\}\}\\t\{\{DATE\}\}/.test(batchTrackerStep) && !/Compute `\{next_num\}`/.test(batchTrackerStep)) {
  pass('batch workers use the coordinator-reserved tracker number');
} else {
  fail('batch workers still compute tracker numbers independently');
}

const batchMachineSummary = batchPrompt.match(/#### Machine Summary[\s\S]*?### Step 3 \u2014 Save the Report/)?.[0] ?? '';
const patternsMachineFields = readFile('src/cli/analyze-patterns.ts').match(/const MACHINE_SUMMARY_FIELDS = new Set\(\[([\s\S]*?)\]\);/)?.[1] ?? '';
if (
  /^via:/m.test(batchMachineSummary) &&
  /^company_confidential:/m.test(batchMachineSummary) &&
  /^reports_to:/m.test(batchMachineSummary) &&
  /['"]via['"]/.test(patternsMachineFields) &&
  /['"]company_confidential['"]/.test(patternsMachineFields) &&
  /['"]reports_to['"]/.test(patternsMachineFields)
) {
  pass('batch Machine Summary fields are preserved by the downstream parser');
} else {
  fail('batch Machine Summary and downstream parser fields are misaligned');
}

// ── 7e. CV SECTION ORDER CHECK IS LANGUAGE-AWARE ────────────────

// SECTION_ALIASES held English titles only, so a CV rendered in one of the
// shipped non-English modes produced zero sections comparable against the
// English cv.md: validateCvSectionOrder() saw fewer than two comparable
// sections and early-returned, and the guard silently did nothing. Polish
// (modes/pl) is covered here — a Polish CV that hoisted Education above
// Doświadczenie zawodowe used to render without complaint while the identical
// English CV was correctly rejected.

console.log('\n7e. CV section order check is language-aware');

for (const header of ['podsumowanie zawodowe', 'doświadczenie zawodowe', 'wykształcenie', 'certyfikaty', 'umiejętności']) {
  if (generatePdfScript.includes(`['${header}',`)) {
    pass(`SECTION_ALIASES maps Polish header: ${header}`);
  } else {
    fail(`SECTION_ALIASES missing Polish header: ${header}`);
  }
}

// generate-pdf.ts imports playwright at module scope; degrade to a warning
// rather than crashing the suite where it is not installed.
let pdfModule = null;
try {
  pdfModule = await import(pathToFileURL(join(ROOT, 'src/cv/pdf.ts')).href);
} catch (e) {
  warn(`Cannot import generate-pdf.ts (${e.code || e.message}) — skipping behavioral section-order tests`);
}

if (pdfModule) {
  const { sectionKey, validateCvSectionOrder } = pdfModule;

  // Canonical keys are language-independent; only the spelling differs.
  const keyCases = [
    ['Podsumowanie zawodowe', 'summary'],
    ['Kompetencje kluczowe', 'competencies'],
    ['Kluczowe kompetencje', 'competencies'], // word-order variant
    ['Doświadczenie zawodowe', 'experience'],
    ['Przebieg kariery', 'experience'],
    ['Wykształcenie', 'education'],
    ['Certyfikaty', 'certifications'],
    ['Umiejętności', 'skills'],
    ['Wyksztalcenie', 'education'],  // diacritics stripped
    ['Umiejetnosci', 'skills'],      // diacritics stripped
    ['Work Experience', 'experience'], // English must be unchanged
    ['Core Competencies', 'competencies'],
  ];
  let keysOk = true;
  for (const [title, expected] of keyCases) {
    const actual = sectionKey(title);
    if (actual !== expected) {
      fail(`sectionKey("${title}") = "${actual}", expected "${expected}"`);
      keysOk = false;
    }
  }
  if (keysOk) pass(`sectionKey resolves all ${keyCases.length} PL/EN heading spellings`);

  // Hermetic cv.md stand-in: passed in directly, so the test does not depend on
  // a cv.md existing in the checkout (it is gitignored).
  const cvMd = [
    '# CV', '## Professional Summary', '## Work Experience',
    '## Education', '## Certifications', '## Skills',
  ].join('\n');
  const titlesToHtml = titles => titles.map(t => `<div class="section-title">${t}</div>`).join('\n');

  const plCorrect = titlesToHtml([
    'Podsumowanie zawodowe', 'Kompetencje kluczowe', 'Doświadczenie zawodowe',
    'Wykształcenie', 'Certyfikaty', 'Umiejętności',
  ]);
  // Education hoisted above Work Experience — the divergence the guard exists to catch.
  const plMisordered = titlesToHtml([
    'Podsumowanie zawodowe', 'Wykształcenie', 'Doświadczenie zawodowe',
  ]);
  const enMisordered = titlesToHtml([
    'Professional Summary', 'Education', 'Work Experience',
  ]);

  const throws = (html, opts) => {
    try { validateCvSectionOrder(html, cvMd, opts); return false; } catch { return true; }
  };

  if (throws(plMisordered)) {
    pass('Polish CV with Education before Work Experience is rejected');
  } else {
    fail('Polish CV with Education before Work Experience was NOT rejected (guard is a no-op)');
  }

  if (!throws(plCorrect)) {
    pass('Polish CV in cv.md order is accepted');
  } else {
    fail('Polish CV in cv.md order was wrongly rejected');
  }

  if (throws(enMisordered)) {
    pass('English CV order check still rejects divergence (no regression)');
  } else {
    fail('English CV order check regressed');
  }

  // --allow-reorder must keep downgrading the divergence to a warning now that
  // Polish CVs actually reach this code path.
  if (!throws(plMisordered, { allowReorder: true })) {
    pass('allowReorder downgrades Polish divergence to a warning');
  } else {
    fail('allowReorder did not suppress Polish divergence');
  }
}
