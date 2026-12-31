// tests/scan-blacklist-and-docs-wiring.test.ts — scan.ts blacklist semantics and the
// scan/modes/docs wiring contracts.
//
// Moved from the inline "9. Local parser contract" section of test-all.mjs
// (Taiga SCOPE Story #55 / Task #59).
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { pass, fail, rmSync, fileExists, ROOT } from './helpers.mjs';

/** Read a repo-relative text file as UTF-8 (follows a one-line `../x` pointer file). */
function readFile(path: string): string {
  const fullPath = join(ROOT, path);
  let content = readFileSync(fullPath, 'utf-8');
  if (content.trim().startsWith('..') && content.trim().split('\n').length === 1) {
    const target = join(dirname(fullPath), content.trim());
    if (existsSync(target)) content = readFileSync(target, 'utf-8');
  }
  return content;
}

console.log('\nScan blacklist and mode/doc wiring');

const scanScript = readFile('src/scan/legacy-scan.ts');
if (
  scanScript.includes('typeof entry.name !== \'string\'') &&
  scanScript.includes('entry.name.trim()') &&
  scanScript.includes('entry.name.toLowerCase()')
) {
  pass('scan.ts guards company names before filtering');
} else {
  fail('scan.ts does not guard company names before filtering');
}

if (
  scanScript.includes("skipIds: ['local-parser']") &&
  scanScript.includes('local parser failed, used API fallback') &&
  scanScript.includes('resolveProvider(company, providers')
) {
  pass('scan.ts falls back to ATS API when local parser fails');
} else {
  fail('scan.ts does not fall back to ATS API when local parser fails');
}

// Company blacklist (#1742): data/blacklist.md is the user's do-not-apply
// list. parseBlacklist keys rows by the shared normalizeCompany() so matching
// is case- and punctuation-insensitive; loadBlacklist on an absent file is a
// no-op (empty Map — the scan filter never fires).
try {
  const { parseBlacklist, loadBlacklist } = await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);
  const bl = parseBlacklist([
    '# Company Blacklist',
    '',
    '| Company | Since | Scope | Reason |',
    '|---------|-------|-------|--------|',
    '| Acme Corp. | 2026-01-15 | company | post-interview process signals |',
    '| Globex | 2026-02-01 | company | zero conversion |',
  ].join('\n'));
  const exact = bl.get('acmecorp');
  if (
    bl.size === 2 &&
    exact && exact.reason === 'post-interview process signals' && exact.since === '2026-01-15' &&
    bl.has('globex') && !bl.has('company')
  ) {
    pass('scan.ts parseBlacklist parses the table and keys by normalized company (#1742)');
  } else {
    fail(`scan.ts parseBlacklist wrong: size=${bl.size} keys=${[...bl.keys()].join(',')}`);
  }

  // Normalization tier: the same key the tracker writers use, so an ATS feed
  // variant ("ACME-CORP", "acme corp") hits the "Acme Corp." row.
  const { normalizeCompany } = await import(pathToFileURL(join(ROOT, 'src/tracker/utils.mjs')).href);
  if (bl.get(normalizeCompany('ACME-CORP')) === exact && bl.get(normalizeCompany('acme corp')) === exact) {
    pass('scan.ts blacklist matching is case/punctuation-insensitive via shared normalizeCompany (#1742)');
  } else {
    fail('scan.ts blacklist matching misses case/punctuation company variants');
  }

  const fixtureRoot = mkdtempSync(join(tmpdir(), 'scope-blacklist-'));
  try {
    const absent = loadBlacklist(join(fixtureRoot, 'data', 'blacklist.md'));
    if (absent instanceof Map && absent.size === 0) {
      pass('scan.ts loadBlacklist with absent file is a no-op empty Map (opt-in, #1742)');
    } else {
      fail('scan.ts loadBlacklist did not return an empty Map for an absent file');
    }
    mkdirSync(join(fixtureRoot, 'data'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'data', 'blacklist.md'), '| Company | Since | Scope | Reason |\n|---|---|---|---|\n| Initech | 2026-03-01 | company | example |\n', 'utf-8');
    const present = loadBlacklist(join(fixtureRoot, 'data', 'blacklist.md'));
    if (present.size === 1 && present.get('initech')?.reason === 'example') {
      pass('scan.ts loadBlacklist reads data/blacklist.md when present (#1742)');
    } else {
      fail('scan.ts loadBlacklist did not parse a present blacklist file');
    }
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
} catch (err: any) {
  fail(`scan.ts blacklist tests crashed: ${err.message}`);
}

// Blacklist wiring: skips are counted and reported (never silent), persisted to
// the scan_runs table (filtered_blacklist column), and --include-blacklisted bypasses the filter.
if (
  scanScript.includes("args.includes('--include-blacklisted')") &&
  scanScript.includes('totalFilteredBlacklist') &&
  scanScript.includes('skipped (blacklist)') &&
  scanScript.includes('filteredBlacklist: totalFilteredBlacklist') &&
  readFile('src/scan-run-store.ts').includes('filtered_blacklist')
) {
  pass('scan.ts wires blacklist counter, summary line, scan_runs column, and --include-blacklisted (#1742)');
} else {
  fail('scan.ts missing blacklist counter/summary/scan_runs/--include-blacklisted wiring');
}

// Prompt-level gates (#1742): oferta + auto-pipeline stop before Block A on a
// blacklist hit and require an explicit override; apply gates before form
// filling. All three quote the user's own recorded reason.
{
  const ofertaGate = readFile('modes/oferta.md');
  const autoGate = readFile('modes/auto-pipeline.md');
  const applyGate = readFile('modes/apply.md');
  if (
    ofertaGate.includes('## Blacklist gate') && ofertaGate.includes('data/blacklist.md') &&
    autoGate.includes('Blacklist gate') && autoGate.includes('data/blacklist.md') &&
    applyGate.includes('Blacklist check') && applyGate.includes('data/blacklist.md')
  ) {
    pass('modes gate on data/blacklist.md before evaluation and form filling (#1742)');
  } else {
    fail('modes missing the data/blacklist.md gate (oferta/auto-pipeline/apply)');
  }
}

// Opt-in CLI extractor wiring (#1449 Phase 2): every read-only JD-extraction
// path must offer `extraction/browser.ts` behind `scan.extractor`, with a silent
// MCP fallback — so the flag actually reaches the JD paths, not just scan/pipeline.
{
  const jdPathModes = ['modes/oferta.md', 'modes/auto-pipeline.md', 'modes/pipeline.md', 'modes/scan.md'];
  const missing = jdPathModes.filter((m) => {
    const src = readFile(m);
    return !(src.includes('src/extraction/browser.ts') && src.includes('scan.extractor'));
  });
  if (missing.length === 0) {
    pass('read-only JD paths wire the opt-in CLI extractor behind scan.extractor (#1449)');
  } else {
    fail(`JD paths missing browser-extract/scan.extractor wiring: ${missing.join(', ')}`);
  }
  // apply must stay on the MCP — the extractor is read-only and never fills forms.
  if (!readFile('modes/apply.md').includes('src/extraction/browser.ts')) {
    pass('apply mode does not route through the read-only extractor (#1449)');
  } else {
    fail('apply mode references extraction/browser.ts — the extractor must not touch the apply/form path');
  }

  // Phase 2b (#1449): the language-market pipeline mirrors must wire the same
  // opt-in extractor, so non-English users get the token saving too.
  const langPipelines = readdirSync(join(ROOT, 'modes'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => `modes/${e.name}/pipeline.md`)
    .filter((p) => existsSync(join(ROOT, p)));
  const langMissing = langPipelines.filter((m) => {
    const src = readFile(m);
    return !(src.includes('src/extraction/browser.ts') && src.includes('scan.extractor'));
  });
  if (langPipelines.length > 0 && langMissing.length === 0) {
    pass(`all ${langPipelines.length} language pipeline mirrors wire the opt-in extractor (#1449 Phase 2b)`);
  } else {
    fail(`language pipeline mirrors missing extractor wiring: ${langMissing.join(', ') || '(none found)'}`);
  }
}

if (readFile('docs/ARCHITECTURE.md').includes('data/blacklist.md')) {
  pass('DATA_CONTRACT.md registers data/blacklist.md as user layer (#1742)');
} else {
  fail('DATA_CONTRACT.md does not register data/blacklist.md');
}

if (fileExists('templates/blacklist.example.md') && readFile('templates/blacklist.example.md').includes('| Company | Since | Scope | Reason |')) {
  pass('templates/blacklist.example.md ships the blacklist table seed (#1742)');
} else {
  fail('templates/blacklist.example.md missing or lacks the table header');
}

const scanMode = fileExists('modes/scan.md') ? readFile('modes/scan.md') : '';
if (
  scanMode.includes('local_parser_ok') &&
  (scanMode.includes('No Expensive Scraping Repetition') || scanMode.includes('no repetir scraping caro')) &&
  (scanMode.includes('name not listed in `local_parser_ok`') || scanMode.includes('nombre no listado en `local_parser_ok`'))
) {
  pass('scan.md skips expensive levels after successful local parser');
} else {
  fail('scan.md missing local_parser_ok skip rules for agent scan');
}

// Guard against scan.md's manual-parse conventions drifting from what providers/*.mjs
// emit and scan.ts's filters consume (location/salary/description). We assert the two
// most specific, consumed-field tokens: Ashby `secondaryLocations` (location_filter) and
// Lever `descriptionPlain` (content_filter + #1597 cross-listing dedup). Raw API
// identifiers → language-neutral, low-brittleness.
if (scanMode.includes('secondaryLocations') && scanMode.includes('descriptionPlain')) {
  pass('scan.md parse conventions document consumed provider fields (ashby secondaryLocations, lever descriptionPlain)');
} else {
  fail('scan.md parse conventions drifted from providers/*.mjs — missing secondaryLocations (ashby) or descriptionPlain (lever) that scan.ts filters consume');
}

if (!fileExists('scripts/parsers/cohere_jobs.py')) {
  pass('Cohere parser example is not bundled as a runtime script');
} else {
  fail('Cohere parser example is still bundled as a runtime script');
}

const portalExample = readFile('templates/portals.example.yml');
if (
  !portalExample.includes('cohere_jobs.py') &&
  portalExample.includes('scripts/parsers/example-js-company-jobs.js') &&
  portalExample.includes('scripts/parsers/example_python_company_jobs.py') &&
  portalExample.includes('already know their target careers URL')
) {
  pass('portals example documents a generic local parser contract');
} else {
  fail('portals example still points at a bundled Cohere parser');
}
