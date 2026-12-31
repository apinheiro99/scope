// tests/local-parser-and-reverse-scan-guards.test.ts — local-parser hardening and the
// scan-ats-full reverse-scan guards (host SSRF guard, date gate, blacklist, content_filter).
//
// Moved from the inline "9. Local parser contract" section of test-all.mjs
// (Taiga SCOPE Story #55 / Task #60).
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

console.log('\nLocal parser and reverse-scan guards');

if (fileExists('providers/local-parser.mjs')) {
  pass('local-parser provider module exists');
} else {
  fail('local-parser provider module is missing');
}

// Security hardening: command allowlist, in-repo script containment, careers_url/company validation.
try {
  const localParser = (await import(pathToFileURL(join(ROOT, 'providers/local-parser.mjs')).href)).default;

  if (localParser.detect({ name: 'X', careers_url: 'https://x.co', parser: { command: 'rm' } }) === null) {
    pass('local-parser rejects a non-interpreter command (e.g. rm)');
  } else {
    fail('local-parser should reject a command that is not a whitelisted interpreter or in-repo script');
  }

  if (localParser.detect({ name: 'X', careers_url: 'https://x.co', parser: { command: 'python3', script: '/etc/passwd' } }) === null) {
    pass('local-parser rejects a script outside the project root');
  } else {
    fail('local-parser should reject a script path that escapes the project root');
  }

  const okEntry = localParser.detect({
    name: 'X', careers_url: 'https://x.co',
    parser: { command: 'node', script: 'src/scan/legacy-scan.ts' },
  });
  if (okEntry && okEntry.url) pass('local-parser accepts a whitelisted interpreter + an in-repo script');
  else fail('local-parser should accept a whitelisted interpreter with an in-repo script');

  let rejectedUrl = false;
  try {
    await localParser.fetch({ name: 'X', careers_url: '--oops', parser: { command: 'python3', args: ['--url', '{careers_url}'] } });
  } catch (e: any) {
    rejectedUrl = /careers_url/.test(e.message);
  }
  if (rejectedUrl) pass('local-parser rejects a non-URL careers_url before spawning (argument injection guard)');
  else fail('local-parser should reject a careers_url that is not http(s)');

  let rejectedCompany = false;
  try {
    await localParser.fetch({ name: '--rf', careers_url: 'https://x.co', parser: { command: 'python3', args: ['--company', '{company}'] } });
  } catch (e: any) {
    rejectedCompany = /company/.test(e.message);
  }
  if (rejectedCompany) pass('local-parser rejects a company name that could be read as a flag');
  else fail('local-parser should reject an unsafe company name');

  if (localParser.detect({ name: 'X', careers_url: 'https://x.co', parser: { command: 'node', args: ['-e', 'process.ex' + 'it(0)'] } }) === null) {
    pass('local-parser rejects inline interpreter code (node -e ...)');
  } else {
    fail('local-parser should reject inline-code flags (-e/-c/--eval)');
  }

  if (localParser.detect({ name: 'X', careers_url: 'https://x.co', parser: { command: 'node', args: ['--eval=globalThis.x=1', 'src/scan/legacy-scan.ts'] } }) === null) {
    pass('local-parser rejects interpreter options before the script (node --eval=… script)');
  } else {
    fail('local-parser should reject interpreter options preceding the parser script');
  }

  if (localParser.detect({ name: 'Yahoo!', careers_url: 'https://x.co', parser: { command: 'node', script: 'src/scan/legacy-scan.ts' } })?.url) {
    pass('local-parser accepts a company name with punctuation when {company} is unused');
  } else {
    fail('local-parser should not reject a fixed-script entry over an unused company placeholder');
  }
} catch (e: any) {
  fail(`local-parser hardening tests crashed: ${e.message}`);
}

// Reverse-scan SSRF guard: a constructed careers_url must resolve to the ATS's own host.
try {
  const { entryOnHost } = await import(pathToFileURL(join(ROOT, 'src/cli/scan/full.ts')).href);
  const canonical = entryOnHost('acme', 'https://jobs.lever.co/acme', (h) => h === 'jobs.lever.co');
  const offHost = entryOnHost('acme', 'https://evil.example.com/acme', (h) => h === 'jobs.lever.co');
  if (canonical && canonical.careers_url === 'https://jobs.lever.co/acme' && offHost === null) {
    pass('scan-ats-full entryOnHost keeps canonical ATS hosts and drops others (SSRF guard)');
  } else {
    fail('scan-ats-full entryOnHost should keep canonical hosts and drop non-canonical ones');
  }
} catch (e: any) {
  fail(`scan-ats-full host-guard test crashed: ${e.message}`);
}

// Reverse-scan date gate (--include-undated) + cap-aware sampling (--shuffle).
try {
  const { classifyPostingDate, sampleCompanies } = await import(pathToFileURL(join(ROOT, 'src/cli/scan/full.ts')).href);
  const cutoff = 1_000_000;
  const dateOk =
    classifyPostingDate({ postedAt: 2_000_000 }, cutoff) === 'keep' &&
    classifyPostingDate({ postedAt: 500_000 }, cutoff) === 'stale' &&
    classifyPostingDate({}, cutoff) === 'undated' &&
    classifyPostingDate({ postedAt: null }, cutoff) === 'undated';
  if (dateOk) pass('scan-ats-full classifyPostingDate: fresh→keep, old→stale, no-date→undated (the --include-undated gate)');
  else fail('scan-ats-full classifyPostingDate gate is wrong');

  const list = ['a', 'b', 'c', 'd', 'e'];
  const prefix = sampleCompanies(list, 3, false);
  const all = sampleCompanies(list, 99, false);
  const shuffled = sampleCompanies(list, 3, true);
  const sampleOk =
    JSON.stringify(prefix) === JSON.stringify(['a', 'b', 'c']) &&        // default = alphabetical prefix
    all.length === 5 &&                                                  // limit >= length → all
    shuffled.length === 3 &&                                             // --shuffle still respects the cap
    shuffled.every((x) => list.includes(x)) &&                           // --shuffle preserves membership
    JSON.stringify(list) === JSON.stringify(['a', 'b', 'c', 'd', 'e']);  // never mutates the input
  if (sampleOk) pass('scan-ats-full sampleCompanies: alphabetical prefix by default; capped, membership-preserving, non-mutating on --shuffle');
  else fail('scan-ats-full sampleCompanies behaves wrong');
} catch (e: any) {
  fail(`scan-ats-full date-gate/sampling test crashed: ${e.message}`);
}

// Reverse-scan blacklist gate: scan-ats-full must share scan.ts's
// user-owned do-not-apply semantics, including audit mode annotation.
try {
  const { filterBlacklistedOffers } = await import(pathToFileURL(join(ROOT, 'src/cli/scan/full.ts')).href);
  const blacklist = new Map([
    ['acmecorp', { company: 'Acme Corp', reason: 'example reason' }],
  ]);
  const offers = [
    { company: 'Acme Corp.', title: 'Software Engineer', url: 'https://example.com/acme' },
    { company: 'Globex', title: 'Software Engineer', url: 'https://example.com/globex' },
  ];
  const skipped = typeof filterBlacklistedOffers === 'function'
    ? filterBlacklistedOffers(offers, blacklist, { includeBlacklisted: false })
    : null;
  const audited = typeof filterBlacklistedOffers === 'function'
    ? filterBlacklistedOffers(offers, blacklist, { includeBlacklisted: true })
    : null;
  const ok =
    skipped?.filteredBlacklist === 1 &&
    skipped.offers.length === 1 &&
    skipped.offers[0].company === 'Globex' &&
    audited?.annotatedBlacklisted === 1 &&
    audited.offers.length === 2 &&
    audited.offers[0].blacklisted === true &&
    audited.offers[0].note.includes('blacklisted: example reason') &&
    offers[0].blacklisted === undefined;
  if (ok) pass('scan-ats-full filters data/blacklist.md matches by default and annotates them under --include-blacklisted (#1911)');
  else fail('scan-ats-full missing blacklist filter/audit semantics (#1911)');
} catch (e: any) {
  fail(`scan-ats-full blacklist test crashed: ${e.message}`);
}

// Reverse-scan content_filter wiring (#1846) — scan-ats-full.ts previously
// imported only buildTitleFilter/buildLocationFilter, so portals.yml's
// content_filter (incl. #1638's per-title-keyword scoping) had zero effect
// on reverse scans. passesFilters() is the shared gate runSeedScan() uses;
// exercise it directly with buildContentFilter/matchedTitleKeywords from
// scan.ts the same way scan-ats-full.ts wires them.
try {
  const { passesFilters } = await import(pathToFileURL(join(ROOT, 'src/cli/scan/full.ts')).href);
  const { buildTitleFilter, buildLocationFilter, buildContentFilter } =
    await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);

  const titleFilterConfig = { positive: ['AI Engineer', 'Instructional Designer'] };
  const titleFilter = buildTitleFilter(titleFilterConfig);
  const locationFilter = buildLocationFilter(null);

  // (a) A posting that fails the GLOBAL content_filter is rejected.
  const globalCf = buildContentFilter({ positive: ['gpt', 'llm'] });
  const failsGlobal = passesFilters(
    { title: 'AI Engineer', location: '', description: 'Kubernetes and Terraform all day' },
    { titleFilter, locationFilter, contentFilter: globalCf, titleFilterConfig },
  );
  if (failsGlobal === false) {
    pass('scan-ats-full passesFilters rejects a posting failing the global content_filter');
  } else {
    fail('scan-ats-full passesFilters should reject postings failing the global content_filter');
  }

  // (b) A posting that fails a PER-TITLE-KEYWORD content_filter override is rejected.
  const scopedCf = buildContentFilter({
    by_title_keyword: { 'AI Engineer': { positive: ['gpt', 'llm', 'claude'] } },
  });
  const failsScoped = passesFilters(
    { title: 'Senior AI Engineer', location: '', description: 'Build internal tools, no ML involved' },
    { titleFilter, locationFilter, contentFilter: scopedCf, titleFilterConfig },
  );
  if (failsScoped === false) {
    pass('scan-ats-full passesFilters rejects a posting failing its by_title_keyword override');
  } else {
    fail('scan-ats-full passesFilters should reject postings failing a by_title_keyword override');
  }

  // (c) Regression for #1636: a posting matched via a DIFFERENT title keyword
  // with no content_filter override for it must NOT be wrongly rejected.
  const passesUnrelated = passesFilters(
    { title: 'Instructional Designer II', location: '', description: 'Designs onboarding curricula' },
    { titleFilter, locationFilter, contentFilter: scopedCf, titleFilterConfig },
  );
  if (passesUnrelated === true) {
    pass('scan-ats-full passesFilters does not leak an unrelated by_title_keyword override onto a different title match');
  } else {
    fail('scan-ats-full passesFilters wrongly rejected a posting whose matched keyword has no override (#1636 regression)');
  }

  // No content_filter configured at all → behaves exactly as before (title/location only).
  const noCf = passesFilters(
    { title: 'AI Engineer', location: '', description: 'Kubernetes and Terraform all day' },
    { titleFilter, locationFilter, contentFilter: null, titleFilterConfig },
  );
  if (noCf === true) {
    pass('scan-ats-full passesFilters passes everything through when content_filter is absent');
  } else {
    fail('scan-ats-full passesFilters should pass all postings when content_filter is absent');
  }
} catch (e: any) {
  fail(`scan-ats-full content_filter wiring test crashed: ${e.message}`);
}
