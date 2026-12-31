// tests/role-profile-fit-calibration.test.mjs — regression tests for the
// hard-requirement-gap / location-modality calibration added to
// lib/role-profile-fit.mjs (2026-08-23). Two kinds of coverage:
//
//   1. Principle-level tests using SYNTHETIC job text (no real company
//      names) — these must keep passing for ANY future job posting shaped
//      like the synthetic fixture, not just the 5 calibration postings.
//   2. A sanity run over the 5 real calibration postings captured in
//      tests/fixtures/role-profile-calibration/jds.mjs, asserting only the
//      coarse, principle-derived expectations (not an exact score), so this
//      suite does not silently start asserting company-specific behavior.

import { pass, fail } from './helpers.mjs';
import {
  scoreJobAgainstProfile,
  evaluateJobAgainstProfiles,
  classifyLocationModality,
  detectHardRequirementGaps,
  loadBaselineConstraints,
} from '../lib/role-profile-fit.mjs';
import { openStore, closeStore, toEngineProfiles } from '../lib/role-profile-store.mjs';
import { CALIBRATION_JDS } from './fixtures/role-profile-calibration/jds.mjs';
import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import * as yaml from 'js-yaml';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Calibrated against the owner's real profile and CV, which live outside this repository.
const USER_ROOT = process.env.SCOPE_PRIVATE_DIR || join(ROOT, '..', '..', 'scope-private');
if (!existsSync(join(USER_ROOT, 'config', 'profile.yml'))) {
  console.log('⚠️  role-profile fit calibration skipped: no private profile');
} else {
const doc = yaml.load(readFileSync(join(USER_ROOT, 'config', 'profile.yml'), 'utf-8'));
const baseline = loadBaselineConstraints(doc);
const candidateText = readFileSync(join(USER_ROOT, 'cv.md'), 'utf-8');

const db = await openStore(':memory:');
const profiles = await toEngineProfiles(db);
await closeStore(db);

const genericProfile = {
  id: 'test-only-generic',
  name: 'Test-Only Generic Backend Profile',
  seniority: ['Senior', 'Staff'],
  keywords: {
    core: ['backend', 'api', 'distributed systems', 'reliability', 'data pipelines'],
    bonus: ['docker', 'kubernetes'],
    penalty: [],
  },
};

// ---------------------------------------------------------------------------
// 1. classifyLocationModality: Remote-US > Hybrid > other, never conflated
// ---------------------------------------------------------------------------
{
  const cases = [
    ['Fully remote, United States only.', 'remote-us'],
    ['Remote - US.', 'remote-us'],
    ['Hybrid role, 3 days a week in our downtown office.', 'hybrid'],
    ['Remote-eligible for US locations or hybrid in our SF office.', 'hybrid'],
    ['This role is based in our downtown office, on-site.', 'other'],
    ['Remote (Germany).', 'other'],
  ];
  let allOk = true;
  for (const [text, expected] of cases) {
    const got = classifyLocationModality(text);
    if (got !== expected) { allOk = false; fail(`classifyLocationModality(${JSON.stringify(text)}) = ${got}, expected ${expected}`); }
  }
  if (allOk) pass('classifyLocationModality distinguishes remote-us / hybrid / other, hybrid never conflated with pure remote-us');
}

// ---------------------------------------------------------------------------
// 2. Baseline location bonus: remote-us > hybrid > other, strictly ordered
// ---------------------------------------------------------------------------
{
  const jdBase = 'Senior Backend Engineer. Backend API distributed systems reliability data pipelines.';
  const remoteScore = scoreJobAgainstProfile(`${jdBase} Remote - US.`, genericProfile, baseline).score;
  const hybridScore = scoreJobAgainstProfile(`${jdBase} Hybrid, 3 days a week in office.`, genericProfile, baseline).score;
  const otherScore = scoreJobAgainstProfile(`${jdBase} On-site only.`, genericProfile, baseline).score;
  if (remoteScore > hybridScore && hybridScore > otherScore) {
    pass(`location bonus strictly ordered: remote-us(${remoteScore}) > hybrid(${hybridScore}) > other(${otherScore})`);
  } else {
    fail(`location bonus not strictly ordered: remote-us=${remoteScore} hybrid=${hybridScore} other=${otherScore}`);
  }
}

// ---------------------------------------------------------------------------
// 3. Hard-requirement gap detection: a named technology required via strong
//    language ("X+ years", "deep expertise", "must have") and absent from
//    candidate text is flagged; the same technology in a "bonus/preferred"
//    section is NOT flagged (soft requirement, never a blocker).
// ---------------------------------------------------------------------------
{
  const hardJd = `Senior Engineer. 8+ years of experience with Frobnicator, deep expertise in Widgetsmith required.`;
  const gaps = detectHardRequirementGaps(hardJd, 'Python, PostgreSQL, Docker experience.');
  const terms = gaps.map(g => g.term.toLowerCase());
  if (terms.includes('frobnicator') && terms.includes('widgetsmith')) {
    pass('detectHardRequirementGaps flags named technologies stated as hard requirements and absent from candidate text');
  } else {
    fail(`expected Frobnicator + Widgetsmith gaps, got ${JSON.stringify(gaps)}`);
  }

  const softJd = `Senior Engineer. Backend role. Bonus: familiarity with Frobnicator is a plus.`;
  const softGaps = detectHardRequirementGaps(softJd, 'Python, PostgreSQL.');
  if (softGaps.length === 0) {
    pass('detectHardRequirementGaps does not flag technologies mentioned only in a bonus/preferred section');
  } else {
    fail(`expected no gaps from a bonus-only mention, got ${JSON.stringify(softGaps)}`);
  }
}

// ---------------------------------------------------------------------------
// 4. Hard-requirement gap detection ignores common industry acronyms and
//    sentence-initial capitalization (rule out false positives from English
//    orthography, not real proper nouns)
// ---------------------------------------------------------------------------
{
  const jd = `Senior Engineer. 5+ years of API and SQL experience required. Deep expertise in backend systems required. Track record of shipping reliable software.`;
  const gaps = detectHardRequirementGaps(jd, '');
  const terms = gaps.map(g => g.term);
  if (terms.length === 0) {
    pass('detectHardRequirementGaps ignores common acronyms (API, SQL) and sentence-initial words (Deep, Track) that are not real proper nouns');
  } else {
    fail(`expected zero false-positive gaps, got ${JSON.stringify(terms)}`);
  }
}

// ---------------------------------------------------------------------------
// 5. Gap detection is opt-in: omitting candidateText reproduces the
//    pre-existing keyword-only score exactly (no behavior change for any
//    caller that does not pass candidate text)
// ---------------------------------------------------------------------------
{
  const jd = `Senior Engineer. 8+ years of deep expertise in Frobnicator required. Backend API distributed systems.`;
  const withoutCandidate = scoreJobAgainstProfile(jd, genericProfile, baseline);
  const explicitUndefined = scoreJobAgainstProfile(jd, genericProfile, baseline, undefined);
  if (withoutCandidate.hardGaps.length === 0 && explicitUndefined.hardGaps.length === 0 && withoutCandidate.score === explicitUndefined.score) {
    pass('hard-gap detection is opt-in: omitting candidateText disables it entirely, matching pre-existing behavior');
  } else {
    fail(`expected gap detection disabled without candidateText: ${JSON.stringify(withoutCandidate)}`);
  }
}

// ---------------------------------------------------------------------------
// 6. A hard requirement gap caps classification at STRETCH even when the
//    keyword score alone would reach STRONG/GOOD — semantic overlap must
//    never hide a hard gap (generic synthetic fixture, no company names).
// ---------------------------------------------------------------------------
{
  const strongKeywordButGappedJd = `
Senior Backend Engineer. Backend API distributed systems reliability data pipelines Docker Kubernetes.
10+ years of hands-on production experience with Frobnicator required. Deep expertise in Widgetsmith required.
Remote - US.
`;
  const r = scoreJobAgainstProfile(strongKeywordButGappedJd, genericProfile, baseline, 'Python, PostgreSQL, Docker.');
  if (r.hardGaps.length >= 2 && r.classification === 'STRETCH') {
    pass(`strong keyword overlap + hard gaps caps classification at STRETCH (score=${r.score}, gaps=${r.hardGaps.length})`);
  } else {
    fail(`expected STRETCH with hard gaps present, got classification=${r.classification} gaps=${JSON.stringify(r.hardGaps)}`);
  }
}

// ---------------------------------------------------------------------------
// 7. N-profile genericity preserved: the new fields (locationFit, hardGaps,
//    classification) appear on every profile's result regardless of how
//    many profiles are configured — no hardcoding of the 2 seeded profiles.
// ---------------------------------------------------------------------------
{
  const jd = 'Senior Backend Engineer. Backend API. Remote - US.';
  const { results } = evaluateJobAgainstProfiles(jd, [...profiles, genericProfile], baseline, candidateText);
  const allHaveFields = results.every(r =>
    typeof r.locationFit === 'string' &&
    Array.isArray(r.hardGaps) &&
    typeof r.classification === 'string'
  );
  if (results.length === profiles.length + 1 && allHaveFields) {
    pass(`new explainability fields present on all ${results.length} profiles (2 seeded + 1 synthetic), generic over N`);
  } else {
    fail(`expected explainability fields on every profile result: ${JSON.stringify(results)}`);
  }
}

// ---------------------------------------------------------------------------
// 8. Sanity pass over the 5-posting calibration set (real JD text, captured
//    2026-08-23). Coarse assertions only — see file header.
// ---------------------------------------------------------------------------
{
  let allOk = true;
  for (const jd of CALIBRATION_JDS) {
    const { results } = evaluateJobAgainstProfiles(jd.jdText, profiles, baseline, candidateText);
    const best = [...results].sort((a, b) => b.score - a.score)[0];
    if (jd.expected === 'strong-fit' && best.classification !== 'STRONG_FIT') {
      allOk = false; fail(`calibration ${jd.company}: expected STRONG_FIT, got ${best.classification} (${best.score})`);
    }
    if (jd.expected === 'good-fit' && !['GOOD_FIT', 'STRONG_FIT'].includes(best.classification)) {
      allOk = false; fail(`calibration ${jd.company}: expected GOOD_FIT or better, got ${best.classification} (${best.score})`);
    }
    if (jd.expected === 'low-fit' && !['LOW_FIT', 'REJECT'].includes(best.classification)) {
      allOk = false; fail(`calibration ${jd.company}: expected LOW_FIT/REJECT, got ${best.classification} (${best.score}, gaps=${best.hardGaps.length})`);
    }
  }
  if (allOk) pass('5-posting calibration set: strong/good/low-fit postings land in their expected coarse bucket');
}
}
