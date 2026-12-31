// tests/scan-url-dedup.test.ts — the URL dedupe gate must recognize a posting
// it has already seen, whatever query string it arrives with.
//
// Two halves, one gate:
//
// 1. `normalizeUrlForDedup` — the *value*: two spellings of one posting must
//    produce one key, and two postings must never collapse onto one.
// 2. `collectSeenUrls` over the canonical postings — the *source*: every posting
//    already in the model, in any lifecycle state, seeds its source URL (Story #254
//    retired the pipeline.md-shaped inbox the gate used to parse).
//
// Both halves guard the same asymmetry: a missed key re-adds a duplicate, but a
// *wrong* key silently hides a real job.
//
// StepStone regenerates its `rltr` parameter on every request, so a dedup key that
// keeps it treats the same posting as new on each scan (one Vonovia posting was
// stored under three URLs across three scans, HDI and Lloyds under four each, and
// every re-add flowed into pipeline.md as a fresh offer to evaluate).
//
// DEDUP_STRIP_PARAMS is an allowlist rather than a blanket strip because the risk
// is asymmetric: an unstripped param leaves a visible duplicate, while stripping an
// identity-bearing one (Greenhouse's `gh_jid`) silently hides a real job. These
// tests pin both sides of that line.
import { pass, fail, ROOT } from './helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { collectSeenUrls } from '../src/scan/legacy-scan.ts';

console.log('\nscan.mjs — normalizeUrlForDedup() ignores tracking params, preserves identity');
try {
  const { normalizeUrlForDedup } = await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);

  // The reported bug: one StepStone posting, two scans, two `rltr` values.
  const SS = 'https://www.stepstone.de/stellenangebote--AI-Engineer-Berlin-Acme--12345-inline.html';
  const a = normalizeUrlForDedup(`${SS}?rltr=23_23_25_seorl_a_0_0_0_0_1_0`);
  const b = normalizeUrlForDedup(`${SS}?rltr=42_17_25_seorl_r_0_0_0_0_1_0`);
  if (a === b && a === normalizeUrlForDedup(SS)) pass('rltr variants collapse onto the bare posting key');
  else fail(`rltr = ${JSON.stringify({ a, b, bare: normalizeUrlForDedup(SS) })}`);

  // utm_* are analytics only.
  const utm = normalizeUrlForDedup('https://jobs.example.com/j/7?utm_source=x&utm_medium=y&utm_campaign=z');
  if (utm === 'https://jobs.example.com/j/7') pass('utm_* parameters are stripped');
  else fail(`utm = ${utm}`);

  // Identity-bearing params MUST survive: collapsing two real postings would
  // silently hide a job, which is worse than re-adding a duplicate.
  const gh1 = normalizeUrlForDedup('https://boards.greenhouse.io/acme/jobs/1?gh_jid=1');
  const gh2 = normalizeUrlForDedup('https://boards.greenhouse.io/acme/jobs/1?gh_jid=2');
  if (gh1 !== gh2) pass('identity params (gh_jid) stay distinct');
  else fail(`collapsed distinct gh_jid postings onto ${gh1}`);

  // A tracking param must not take a real one with it.
  const mixed = normalizeUrlForDedup('https://jobs.example.com/j?gh_jid=9&rltr=abc&utm_source=feed');
  if (mixed === 'https://jobs.example.com/j?gh_jid=9') pass('only tracking params are dropped from a mixed query');
  else fail(`mixed query = ${mixed}`);

  // Untracked URLs must keep matching what is already in scan-history.
  const plain = 'https://jobs.ashbyhq.com/acme/abc-123';
  if (normalizeUrlForDedup(plain) === plain) pass('a tracking-free URL is left unchanged');
  else fail(`plain = ${normalizeUrlForDedup(plain)}`);

  // pipeline.md supports `local:jds/foo.md`. `local:` is a valid URL scheme, so this
  // parses and round-trips unchanged rather than hitting the catch — either way the
  // key must equal the input, or a local JD would be re-added on every scan.
  const local = 'local:jds/acme-ai-engineer.md';
  if (normalizeUrlForDedup(local) === local) pass('local: pipeline entries round-trip unchanged');
  else fail(`local = ${normalizeUrlForDedup(local)}`);

  // A genuinely unparseable value (no scheme) is what the catch actually handles.
  const bare = 'jds/acme-ai-engineer.md';
  if (normalizeUrlForDedup(bare) === bare) pass('scheme-less values pass through unchanged');
  else fail(`scheme-less = ${normalizeUrlForDedup(bare)}`);

  // Empty and nullish input is returned as-is, so a blank history cell never
  // becomes the shared key that every other blank cell dedups against.
  if (normalizeUrlForDedup('') === '' && normalizeUrlForDedup(null) === null && normalizeUrlForDedup(undefined) === undefined) {
    pass('empty/nullish input is returned unchanged');
  } else {
    fail('empty/nullish input should be returned unchanged');
  }
} catch (err) {
  fail(`scan.ts normalizeUrlForDedup tests crashed: ${err && err.message}`);
}

console.log('\nscan.ts — collectSeenUrls() seeds from the canonical postings');
try {
  const { normalizeUrlForDedup } = await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);

  const POSTINGS = [
    { url: 'https://boards.greenhouse.io/acme/jobs/1', company: 'Acme Corp', title: 'Staff Engineer', label: 'a pending posting' },
    { url: 'https://jobs.example.com/posting/2', company: 'Acme Corp', title: 'AI PM', label: 'a processed posting' },
    { url: 'https://jobs.example.com/posting/5', company: 'Acme Corp', title: 'Backend Engineer', label: 'an expired posting' },
    // Where the URL may END: `~` is RFC 3986 unreserved (`~user` paths) and `)` is a sub-delim
    // (parenthesised region suffixes). Truncating either would stop the posting deduping AND
    // seed a bare prefix that every other posting on the host false-dedupes against.
    { url: 'https://jobs.example.com/~acme/jobs/11', company: 'Acme Corp', title: 'SRE', label: 'a tilde path' },
    { url: 'https://jobs.example.com/jobs/12(eu)', company: 'Acme Corp', title: 'SRE (EU)', label: 'a parenthesised suffix' },
  ];
  const seen = collectSeenUrls({ postings: [...POSTINGS, { url: null, company: 'Acme Corp', title: 'No URL' }] }).seen;

  for (const { url, label } of POSTINGS) {
    if (seen.has(normalizeUrlForDedup(url))) pass(`canonical postings: ${label} reaches the URL gate intact`);
    else fail(`canonical postings: ${label} did not reach the URL gate — ${url} is missing`);
  }

  // Exact size, not just membership: a truncated or over-greedy key would add a
  // near-miss alongside the right one and still pass every check above.
  if (seen.size === POSTINGS.length) pass(`canonical postings: ${POSTINGS.length} URL-bearing postings seed exactly ${POSTINGS.length} keys (a posting without a URL seeds nothing)`);
  else fail(`expected ${POSTINGS.length} keys, got ${seen.size}: [${[...seen].join(', ')}]`);

  // A cosmetic variant of a stored URL is the same posting.
  const variant = collectSeenUrls({ postings: [{ url: 'https://boards.greenhouse.io/acme/jobs/1', company: 'A', title: 'T' }] }).seen;
  if (variant.has(normalizeUrlForDedup('https://boards.greenhouse.io/acme/jobs/1?utm_source=feed'))) pass('canonical postings: a tracking-param variant of a stored URL is already seen');
  else fail('a tracking-param variant of a stored URL was not recognized');
} catch (err) {
  fail(`scan.ts collectSeenUrls tests crashed: ${err && err.message}`);
}
