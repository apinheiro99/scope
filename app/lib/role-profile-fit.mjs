// lib/role-profile-fit.mjs — deterministic, data-driven multi-profile job fit engine.
//
// SCOPE historically scored every job against ONE implicit profile (the
// candidate's whole cv.md + a flat `target_roles.archetypes` list used only
// for keyword extraction — see providers/_profile-keywords.mjs). That is fine
// when a candidate has a single coherent target, but a candidate who is
// genuinely two things at once (e.g. Senior Backend/Platform engineer AND
// Staff Research/Applied-AI engineer) gets a blended, watered-down signal
// out of a single archetype bucket — a job that is a 5/5 Research fit and a
// 1/5 Backend fit reads as an unremarkable ~3/5 overall.
//
// This module scores a job description against an arbitrary list of named
// "role profiles" independently — NEVER averaged across profiles — and
// reports, per profile: a 0-5 score, matched/missing evidence, and a
// classification tier. It then consolidates across all profiles generically
// (best match / good-fit set / no-fit) purely by comparing per-profile
// scores. The engine has NO knowledge of how many profiles exist or what
// they are called — adding a 3rd, 10th, or Nth profile is a data change in
// config/profile.yml's `role_profiles:` list, never a code change here.
//
// This is a lightweight, explainable pre-filter/regression-testable layer —
// it does NOT replace the LLM-judgment A-F evaluation in modes/oferta.md,
// which stays holistic ("no arithmetic formula" per modes/_shared.md). This
// engine gives that flow (and CI) a deterministic signal for "which
// profile(s) does this job actually speak to" that can be asserted on in
// tests without calling a model.

const DEFAULT_THRESHOLDS = {
  strong: 4.0,   // score >= strong -> "strong fit"
  good: 3.0,     // score >= good   -> counts as a "good fit" for consolidation
};

function normalize(text) {
  return String(text || '').toLowerCase();
}

function countKeywordHits(haystack, keywords = []) {
  const hits = [];
  for (const kw of keywords) {
    const needle = String(kw || '').trim().toLowerCase();
    if (!needle) continue;
    if (haystack.includes(needle)) hits.push(kw);
  }
  return hits;
}

/**
 * Classifies how a job's location text maps to the candidate's stated
 * preference (Remote-US > Hybrid > everything else), generic across any
 * profile/company. Never a hard filter — callers decide what bonus (if any)
 * to attach to each bucket; this function only reads the text.
 *
 * 'hybrid' is checked before 'remote-us' because JD text frequently mixes
 * both words (e.g. "remote-eligible or hybrid in San Francisco") and a
 * hybrid/in-office cadence is the more specific, more binding signal.
 * @param {string} text raw or already-normalized job text
 * @returns {'remote-us'|'hybrid'|'other'}
 */
export function classifyLocationModality(text) {
  const t = normalize(text);
  const hybridRe = /\bhybrid\b|\bin[- ]office\b[^.\n]{0,40}\d+\s*days?|\d+\s*days?[^.\n]{0,40}\b(office|week)\b/;
  if (hybridRe.test(t)) return 'hybrid';
  const remoteUsRe = /(remote[^.\n]{0,20}(u\.?s\.?|usa|united states)|(u\.?s\.?|usa|united states)[^.\n]{0,20}remote)/;
  if (remoteUsRe.test(t)) return 'remote-us';
  return 'other';
}

// Ubiquitous industry-standard acronyms/abbreviations that show up
// capitalized in almost any JD but do not, by themselves, signal a named
// proprietary tool or a narrow specialization the way "Databricks" or
// "Kubernetes" does. Kept deliberately generic (no company/product names) so
// it never needs updating per employer.
const COMMON_ACRONYMS = new Set([
  'sre', 'api', 'apis', 'sql', 'aws', 'gcp', 'etl', 'elt', 'sdk', 'ml', 'ai',
  'llm', 'llms', 'http', 'https', 'rest', 'json', 'yaml', 'ci', 'cd', 'us',
  'usa', 'phd', 'cs', 'io', 'ui', 'ux', 'os', 'vm', 'saas', 'b2b', 'b2c',
  'jd', 'hr', 'sme', 'swe', 'url', 'yoe', 'ic',
]);

// Generic seniority/role/report vocabulary — words every JD and every
// internally-generated evaluation report uses constantly, in English, with a
// capital letter (titles, headers, "Seniority: Staff" style metadata lines).
// None of these name a specific technology, so none should ever count as a
// hard-requirement gap. Deliberately generic — not tied to any company,
// profile, or technology, and safe to reuse for any future JD/report text.
const GENERIC_ROLE_WORDS = new Set([
  'senior', 'staff', 'junior', 'principal', 'director', 'lead', 'manager',
  'seniority', 'experience', 'experienced', 'developer', 'engineer',
  'engineering', 'build', 'building', 'design', 'designed', 'growth',
  'company', 'quality', 'context', 'minimum', 'required', 'coordinate',
  'mentoring', 'security', 'sensitive', 'collaboration', 'integrate',
  'develop', 'sustained', 'learned', 'needed', 'market', 'names', 'days',
  'ago', 'unlikely', 'sell', 'must', 'have', 'expert', 'extensive',
  'proven', 'track', 'record', 'deep', 'not', 'generic', 'level',
]);

// Requirement phrasing that promotes a stated experience/skill from a
// generic keyword to a hard requirement — "we need this, not merely
// keyword-adjacent to it". Deliberately generic language patterns, not tied
// to any technology, profile, or employer.
const HARD_REQUIREMENT_MARKER_RE = /\bmust have\b|\brequired\b|\bdeep expertise\b|\bextensive experience\b|\bproven experience\b|\bexpert[- ]level\b|\btrack record\b|\bnot generic\b|\d+\+?\s*(?:to\s*\d+\s*)?years?\b/i;

// Sections that name technologies without asserting the candidate must
// already have them (nice-to-have framing) — excluded from hard-gap
// scanning so a "bonus"/"preferred" list never gets treated as a blocker.
const SOFT_REQUIREMENT_SECTION_RE = /\b(bonus|nice[- ]to[- ]have|preferred|plus|would love)\b/i;

function extractCapitalizedTerms(sentence) {
  // Lowercase the sentence-initial letter first: English capitalizes the
  // first word of every sentence regardless of whether it is a proper noun
  // ("Deep expertise...", "Track record..."), so scanning from position 0
  // would misread ordinary opening words as named technologies. A real
  // proper noun stays capitalized wherever it appears in the sentence.
  const scanned = sentence.replace(/^(\s*)([A-Z])/, (_, ws, c) => ws + c.toLowerCase());
  const re = /\b[A-Z][A-Za-z0-9]{1,20}(?:[ -][A-Z][A-Za-z0-9]{1,20}){0,2}\b/g;
  const matches = scanned.match(re) || [];
  return matches.filter(term => {
    const key = term.toLowerCase();
    if (COMMON_ACRONYMS.has(key)) return false;
    // A multi-word match ("Unity Catalog") only needs its first word clean
    // of generic-role vocabulary to count; a single-word match must not be
    // one of those generic words itself.
    const firstWord = key.split(/[ -]/)[0];
    if (!key.includes(' ') && !key.includes('-') && GENERIC_ROLE_WORDS.has(key)) return false;
    if (GENERIC_ROLE_WORDS.has(firstWord) && !key.includes(' ') && !key.includes('-')) return false;
    return true;
  });
}

// A line is only scanned for hard requirements when it reads like actual
// prose (a real sentence about what the role needs), not a markdown
// artifact: a bold/heading marker, a table row, or a short "Label: value"
// metadata line (e.g. "**Seniority:** Senior IC", "JD: ..."). Internally
// generated evaluation reports are full of exactly this kind of structured
// metadata, which is not job-requirement prose and must never feed the
// hard-gap detector.
function isScannableProseLine(line) {
  const trimmed = line.trim();
  if (trimmed.length < 15 || trimmed.length > 400) return false;
  if (/[*#|>]/.test(trimmed)) return false;
  // "Label: rest" with a short (<=3 word) label before the first colon is
  // metadata, not a requirement sentence.
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx !== -1 && colonIdx < 40 && trimmed.slice(0, colonIdx).trim().split(/\s+/).length <= 3) return false;
  const wordCount = trimmed.split(/\s+/).length;
  return wordCount >= 6;
}

/**
 * Finds job-description sentences that state a HARD requirement (years-of-
 * experience phrasing, "must have", "deep expertise", etc. — see
 * HARD_REQUIREMENT_MARKER_RE) naming a specific capitalized
 * technology/tool/platform that never appears anywhere in the candidate's
 * own text. This is the generic mechanism behind rule "hard requirements
 * outrank semantic keyword overlap" — it does not know about any specific
 * company or profile; it only reads sentence structure + capitalization +
 * candidate-text presence.
 *
 * Deliberately conservative: a missing acronym from COMMON_ACRONYMS never
 * counts (too common/ambiguous to be a real specialization signal), and a
 * "bonus/preferred/nice-to-have" sentence is skipped entirely (rule:
 * distinguish central/required stack from desirable/substitutable stack).
 *
 * @param {string} jobText original-case job description text
 * @param {string} candidateText original-case candidate text (e.g. cv.md);
 *   pass '' or omit to disable gap detection entirely (opt-in — a caller
 *   with no candidate text on hand gets the pre-existing keyword-only score)
 * @returns {Array<{requirement:string, term:string}>}
 */
export function detectHardRequirementGaps(jobText, candidateText) {
  if (candidateText == null) return [];
  const source = String(jobText || '');
  const candidate = String(candidateText || '');
  // Split into lines first (markdown structure is line-oriented), then each
  // line into sentences — and only keep lines that read like actual
  // requirement prose (see isScannableProseLine) before either check runs.
  const sentences = source.split('\n')
    .filter(isScannableProseLine)
    .flatMap(line => line.split(/(?<=[.;])\s+/));
  const gaps = [];
  const seenTerms = new Set();
  for (const sentence of sentences) {
    if (SOFT_REQUIREMENT_SECTION_RE.test(sentence)) continue;
    if (!HARD_REQUIREMENT_MARKER_RE.test(sentence)) continue;
    for (const term of extractCapitalizedTerms(sentence)) {
      const key = term.toLowerCase();
      if (seenTerms.has(key)) continue;
      const presentInCandidate = new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(candidate);
      if (presentInCandidate) continue;
      seenTerms.add(key);
      gaps.push({ requirement: sentence.trim().replace(/\s+/g, ' ').slice(0, 160), term });
    }
  }
  return gaps;
}

/**
 * Generic score -> label classification. Encodes "a hard requirement gap
 * caps the classification at STRETCH regardless of how high the keyword
 * score is" — the rule that semantic similarity must never hide a hard
 * gap — without referencing any specific profile or technology.
 * @param {number} score final 0-5 score (after hard-gap penalty)
 * @param {number} hardGapCount
 * @param {{strong:number, good:number}} thresholds
 * @returns {'STRONG_FIT'|'GOOD_FIT'|'STRETCH'|'LOW_FIT'|'REJECT'}
 */
function classifyFit(score, hardGapCount, thresholds) {
  if (score < 0.5) return 'REJECT';
  if (score < thresholds.good) return 'LOW_FIT';
  if (hardGapCount > 0) return 'STRETCH';
  if (score >= thresholds.strong) return 'STRONG_FIT';
  return 'GOOD_FIT';
}

/**
 * Reads the `role_profiles` list from a parsed profile.yml document.
 * Returns [] when absent so callers can fail open (no profiles configured
 * yet = no dual/multi-profile scoring, existing single-CV behavior is
 * untouched).
 * @param {any} profileDoc parsed config/profile.yml
 * @returns {Array<object>} raw profile config entries
 */
export function loadRoleProfiles(profileDoc) {
  const list = profileDoc && profileDoc.role_profiles;
  return Array.isArray(list) ? list.filter(p => p && typeof p === 'object' && p.id) : [];
}

/**
 * Adapts config/profile.yml's `baseline_constraints:` (snake_case, as a user
 * would write YAML) into the shape `scoreJobAgainstProfile`/
 * `evaluateJobAgainstProfiles` expect. Fails open to {} on anything missing.
 * @param {any} profileDoc parsed config/profile.yml
 * @returns {object}
 */
export function loadBaselineConstraints(profileDoc) {
  const raw = (profileDoc && profileDoc.baseline_constraints) || {};
  return {
    remoteUsBonus: !!raw.remote_us_bonus,
    negativeSignals: Array.isArray(raw.negative_signals) ? raw.negative_signals : [],
  };
}

/**
 * Scores free-text job content against a single role profile config.
 *
 * Profile config shape (all fields optional except `id`):
 *   {
 *     id: 'backend-platform',
 *     name: 'Senior Backend / Platform / Data Systems',
 *     seniority: ['Senior', 'Staff', 'Lead'],
 *     keywords: { core: [...], bonus: [...], penalty: [...] },
 *     thresholds: { strong: 4.0, good: 3.0 },   // optional per-profile override
 *   }
 *
 * Score model (0-5, deterministic, no LLM call):
 *   - core keyword hits carry the most weight (up to 3.5 pts, saturating)
 *   - bonus keyword hits add up to 1.0 pt
 *   - seniority match adds up to 0.5 pt; an explicit seniority MISS (job
 *     states a level and none of the profile's accepted levels appear) costs
 *     0.5 pt
 *   - penalty keyword hits subtract up to 1.5 pts
 *   - baseline constraints (shared across all profiles, e.g. US-remote,
 *     minimum seniority) are applied identically to every profile so they
 *     never favor one profile over another
 *
 * @param {string} jobText job description / requirements text
 * @param {object} profileConfig one entry from role_profiles
 * @param {object} [baseline] shared cross-profile constraints (see
 *   `scoreAgainstBaseline`); pass {} to skip baseline weighting entirely
 * @param {string} [candidateText] candidate's own text (e.g. cv.md), used
 *   only for hard-requirement gap detection (see `detectHardRequirementGaps`).
 *   Omit/undefined to skip that step entirely — pre-existing callers that
 *   never pass this keep the exact prior score/tier behavior.
 * @returns {{id:string,name:string,score:number,tier:string,matched:object,
 *   missingCore:string[],locationFit:string,hardGaps:Array,classification:string}}
 */
export function scoreJobAgainstProfile(jobText, profileConfig, baseline = {}, candidateText = undefined) {
  const text = normalize(jobText);
  const kw = (profileConfig && profileConfig.keywords) || {};
  const core = Array.isArray(kw.core) ? kw.core : [];
  const bonus = Array.isArray(kw.bonus) ? kw.bonus : [];
  const penalty = Array.isArray(kw.penalty) ? kw.penalty : [];

  const coreHits = countKeywordHits(text, core);
  const bonusHits = countKeywordHits(text, bonus);
  const penaltyHits = countKeywordHits(text, penalty);

  // Core keyword coverage saturates at 3.5 pts once ~60% of the list (or 6
  // keywords, whichever is smaller) is present — rewards breadth without
  // requiring a job posting to mention every single keyword verbatim.
  const coreTarget = Math.max(1, Math.min(6, Math.ceil(core.length * 0.6) || core.length));
  const corePts = core.length ? Math.min(3.5, (coreHits.length / coreTarget) * 3.5) : 0;
  const bonusPts = bonus.length ? Math.min(1.0, (bonusHits.length / bonus.length) * 1.0) : 0;
  const penaltyPts = penalty.length ? Math.min(1.5, (penaltyHits.length / penalty.length) * 1.5) : 0;

  let seniorityPts = 0;
  const levels = Array.isArray(profileConfig.seniority) ? profileConfig.seniority.map(l => String(l).toLowerCase()) : [];
  if (levels.length) {
    const mentionsAnyLevel = levels.some(l => text.includes(l));
    // Only penalize when the JD names a *different* recognized seniority
    // word than any this profile accepts — silence isn't a miss.
    const KNOWN_LEVELS = ['intern', 'junior', 'associate', 'mid-level', 'senior', 'staff', 'principal', 'lead', 'director'];
    const mentionsOtherKnownLevel = KNOWN_LEVELS.some(l => text.includes(l) && !levels.includes(l));
    if (mentionsAnyLevel) seniorityPts = 0.5;
    else if (mentionsOtherKnownLevel) seniorityPts = -0.5;
  }

  const baselinePts = scoreAgainstBaseline(text, baseline);

  // Hard-requirement gaps (rule: explicit "must have"/"N+ years"/"deep
  // expertise" language naming a specific technology absent from the
  // candidate's own text outranks generic keyword overlap) — opt-in via
  // candidateText, profile-agnostic, company-agnostic.
  const hardGaps = detectHardRequirementGaps(jobText, candidateText);
  const hardGapPts = Math.min(2.0, hardGaps.length * 0.7);

  let score = corePts + bonusPts + seniorityPts + baselinePts - penaltyPts - hardGapPts;
  score = Math.max(0, Math.min(5, score));
  score = Math.round(score * 10) / 10;

  const thresholds = { ...DEFAULT_THRESHOLDS, ...(profileConfig.thresholds || {}) };
  const tier = score >= thresholds.strong ? 'strong' : score >= thresholds.good ? 'good' : 'weak';
  const locationFit = classifyLocationModality(jobText);
  const classification = classifyFit(score, hardGaps.length, thresholds);

  return {
    id: profileConfig.id,
    name: profileConfig.name || profileConfig.id,
    score,
    tier,
    matched: { core: coreHits, bonus: bonusHits, penalty: penaltyHits },
    missingCore: core.filter(k => !coreHits.includes(k)),
    locationFit,
    hardGaps,
    classification,
  };
}

/**
 * Shared, profile-agnostic constraints (US focus, remote-US bonus, etc.) —
 * applied identically to every profile so baseline signals never advantage
 * one profile's score over another's. Purely additive/neutral by default
 * (returns 0 unless the job text gives positive evidence), so it never
 * fabricates score for an otherwise irrelevant job.
 * @param {string} normalizedText already-lowercased job text
 * @param {object} baseline e.g. { remoteUsBonus: true }
 * @returns {number}
 */
function scoreAgainstBaseline(normalizedText, baseline = {}) {
  if (!baseline || typeof baseline !== 'object') return 0;
  let pts = 0;
  if (baseline.remoteUsBonus) {
    // Remote-US is a ranking factor, not an absolute filter (rule: hybrid
    // and onsite postings must still be scoreable, just lower-priority than
    // a comparable remote-US one). classifyLocationModality is already
    // called again in scoreJobAgainstProfile for the explainable
    // `locationFit` field — recomputing here keeps this function
    // self-contained/independently testable.
    const modality = classifyLocationModality(normalizedText);
    if (modality === 'remote-us') pts += 0.5;
    else if (modality === 'hybrid') pts += 0.15;
  }
  if (Array.isArray(baseline.negativeSignals)) {
    const negHits = countKeywordHits(normalizedText, baseline.negativeSignals);
    pts -= Math.min(1.0, negHits.length * 0.5);
  }
  return pts;
}

/**
 * Evaluates a job against ALL given role profiles independently and
 * consolidates the results. Generic over N profiles — never branches on a
 * specific profile id or count.
 *
 * @param {string} jobText
 * @param {Array<object>} profiles role_profiles entries (any length, incl. 0)
 * @param {object} [baseline] shared cross-profile constraints
 * @param {string} [candidateText] see `scoreJobAgainstProfile` — omit to
 *   keep pre-existing keyword-only scoring for every profile
 * @returns {{
 *   results: Array<ReturnType<typeof scoreJobAgainstProfile>>,
 *   bestProfile: object|null,
 *   goodFits: Array<object>,
 *   noRelevantFit: boolean,
 * }}
 */
export function evaluateJobAgainstProfiles(jobText, profiles = [], baseline = {}, candidateText = undefined) {
  const results = profiles.map(p => scoreJobAgainstProfile(jobText, p, baseline, candidateText));
  const sorted = [...results].sort((a, b) => b.score - a.score);
  const goodFits = sorted.filter(r => r.tier !== 'weak');
  const bestProfile = goodFits.length ? sorted[0] : null;
  return {
    results,
    bestProfile,
    goodFits,
    noRelevantFit: goodFits.length === 0,
  };
}
