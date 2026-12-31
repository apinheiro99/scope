// tests/interview-session-and-match-star.test.mjs — interview session
// producer scaffold/gitignore contract (#956/#1242), src/interview/match-star.mjs
// keyword scorer (incl. non-Latin story banks, #2847), and
// prepare-application.mjs's ATS auto-fill contract (no network, EU Lever
// allowlist, output/ path restriction, https-only).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { pathToFileURL } from 'url';
import { pass, fail, run, fileExists, ROOT } from './helpers.mjs';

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

// ── 52. INTERVIEW SESSION PRODUCER (#956 / #1242 contract) ──────

console.log('\n52. Interview session producer (#1242 transcript contract)');

// Scaffold is system-owned and MUST ship (tracked).
for (const f of ['interview-prep/sessions/.gitkeep', 'docs/ARCHITECTURE.md']) {
  if (!fileExists(f)) {
    fail(`Missing session scaffold: ${f}`);
  } else if (run('git', ['ls-files', f])) {
    pass(`Session scaffold shipped (tracked): ${f}`);
  } else {
    fail(`Session scaffold exists but is NOT tracked (won't ship): ${f}`);
  }
}

// Real session files contain real names/companies — they MUST be gitignored.
{
  const real = 'interview-prep/sessions/acme-corp-instructional-designer-behavioral-2026-06-01.md';
  if (run('git', ['check-ignore', real])) {
    pass('Real session files are gitignored (PII never committed)');
  } else {
    fail(`Real session file is NOT gitignored: ${real}`);
  }
}

// ...but the scaffold itself must be force-included past that ignore rule.
for (const f of ['interview-prep/sessions/.gitkeep', 'docs/ARCHITECTURE.md']) {
  if (run('git', ['check-ignore', f])) {
    fail(`Session scaffold is gitignored (won't ship): ${f}`);
  } else {
    pass(`Session scaffold is force-included past the ignore rule: ${f}`);
  }
}

// Both producers must document writing a session transcript with competency tags.
for (const mode of ['modes/interview/debrief.md', 'modes/interview/practice.md']) {
  const body = readFile(mode);
  if (body.includes('interview-prep/sessions/')) {
    pass(`${mode} writes to interview-prep/sessions/`);
  } else {
    fail(`${mode} does not write a session transcript (producer missing)`);
  }
  if (body.includes('<!-- competency:')) {
    pass(`${mode} emits the competency tag`);
  } else {
    fail(`${mode} does not emit the <!-- competency: --> tag`);
  }
}

// The README is the consumer contract — it must document speaker labels + tag format.
if (!fileExists('docs/ARCHITECTURE.md')) {
  fail('sessions/README.md missing — cannot verify the consumer contract');
} else {
  const readme = readFile('docs/ARCHITECTURE.md');
  if (readme.includes('**Interviewer:**') && readme.includes('**Candidate:**')) {
    pass('sessions/README documents Interviewer/Candidate speaker labels');
  } else {
    fail('sessions/README missing speaker-label contract');
  }
  if (readme.includes('<!-- competency:')) {
    pass('sessions/README documents the competency tag format');
  } else {
    fail('sessions/README missing competency tag format');
  }
}

// ── src/interview/match-star.mjs — fixture story-bank + top match assertion ───────────────

console.log('\n🧪 Testing src/interview/match-star.mjs keyword scorer...');

try {
  // Import the real production functions — tests exercise actual implementation
  const { parseStories, tokenize, score } = await import(pathToFileURL(join(ROOT, 'src/interview/match-star.mjs')).href);

  // Inline fixture: two stories with distinct competency tags
  const FIXTURE_MD = `
### [Leadership] Led cross-functional rollout under deadline

**Source:** Work
**S (Situation):** Our team had 3 weeks to ship a platform migration affecting 6 departments.
**T (Task):** I was asked to coordinate across engineering, ops, and comms with no formal authority.
**A (Action):** I mapped dependencies, ran daily standups, and escalated blockers to leadership.
**R (Result):** Shipped on time, zero downtime, positive feedback from all department leads.
**Reflection:** Influence without authority is the real skill.
**Best for questions about:** leadership, project management, cross-functional collaboration, deadline pressure

### [Conflict] Resolved a data pipeline disagreement with a senior engineer

**Source:** Work
**S (Situation):** A senior engineer wanted to rewrite our ETL in Spark; I thought it was premature.
**T (Task):** Present my case without creating a political problem.
**A (Action):** I pulled query benchmarks and showed the bottleneck was upstream, not the pipeline itself.
**R (Result):** Team agreed to a targeted fix; saved 6 weeks of rewrite work.
**Reflection:** Data beats seniority.
**Best for questions about:** conflict resolution, disagreement, data-driven decision making, stakeholder management
`.trim();

  const stories = parseStories(FIXTURE_MD);

  if (stories.length === 2) {
    pass('match-star fixture: parseStories returns 2 stories');
  } else {
    fail(`match-star fixture: expected 2 stories, got ${stories.length}`);
  }

  // Leadership question → should match story[0] (leadership/deadline tags)
  const leadershipQ = tokenize('Tell me about a time you led a project under deadline pressure');
  const leadershipScores = stories.map(s => score(s, leadershipQ, []));
  if (leadershipScores[0] > leadershipScores[1]) {
    pass('match-star scorer: leadership question surfaces the leadership story first');
  } else {
    fail(`match-star scorer: leadership question picked wrong story (scores: ${leadershipScores})`);
  }

  // Conflict question → should match story[1] (conflict/disagreement tags)
  const conflictQ = tokenize('Describe a conflict or disagreement with a colleague');
  const conflictScores = stories.map(s => score(s, conflictQ, []));
  if (conflictScores[1] > conflictScores[0]) {
    pass('match-star scorer: conflict question surfaces the conflict story first');
  } else {
    fail(`match-star scorer: conflict question picked wrong story (scores: ${conflictScores})`);
  }

  // Tag-match weight (3) should outweigh body-match weight (1) for a tag-exact token
  const tagExactQ = tokenize('stakeholder management');
  const tagExactScores = stories.map(s => score(s, tagExactQ, []));
  if (tagExactScores[1] >= 6) {
    pass('match-star scorer: tag-exact match yields ≥ 6 points (3 per token × 2 tokens)');
  } else {
    fail(`match-star scorer: tag-exact match score too low (got ${tagExactScores[1]})`);
  }

  // Regression: tag scoring must use tokenized exact membership, not a substring
  // test — otherwise short query tokens (ai, ml, go, qa…) spuriously collide
  // inside longer tag WORDS (token "ai" inside "maintainability") for a false +3,
  // inflating irrelevant stories above genuinely relevant ones.
  // With empty title/theme/action/result and no JD, total score == the tag bonus.
  const mkTagStory = (tags) => ({ tags, title: '', theme: '', action: '', result: '' });
  const aiVsMaintainability = score(mkTagStory(['maintainability']), tokenize('ai'), []);
  if (aiVsMaintainability === 0) {
    pass('match-star scorer: short token "ai" does not substring-match tag "maintainability" (bonus 0)');
  } else {
    fail(`match-star scorer: token "ai" spuriously matched tag "maintainability" (expected 0, got ${aiVsMaintainability})`);
  }
  const leadershipExactTag = score(mkTagStory(['leadership']), tokenize('leadership'), []);
  if (leadershipExactTag === 3) {
    pass('match-star scorer: exact tag token "leadership" still scores +3 after tokenized fix');
  } else {
    fail(`match-star scorer: exact tag match regressed (expected 3, got ${leadershipExactTag})`);
  }

  // Non-Latin story banks (#2847). tokenize() stripped [^a-z0-9\s], so a story
  // written in Russian or Hindi produced [] and scored 0 against a question in
  // the SAME language — the matcher was inert, not degraded, for anyone whose
  // language.output is not English.
  {
    const mk = (title, theme, action, result, tags = []) => ({ title, theme, action, result, tags });
    const ru = mk('\u041C\u0438\u0433\u0440\u0430\u0446\u0438\u044F \u043F\u043B\u0430\u0442\u0435\u0436\u0435\u0439', '\u043F\u043B\u0430\u0442\u0435\u0436\u0438', '\u0412\u043E\u0437\u0433\u043B\u0430\u0432\u0438\u043B \u043C\u0438\u0433\u0440\u0430\u0446\u0438\u044E \u043F\u043B\u0430\u0442\u0451\u0436\u043D\u043E\u0439 \u043F\u043B\u0430\u0442\u0444\u043E\u0440\u043C\u044B', '\u0421\u043D\u0438\u0437\u0438\u043B \u043E\u0442\u043A\u0430\u0437\u044B', ['\u043F\u043B\u0430\u0442\u0435\u0436\u0438']);
    const hi = mk('\u092D\u0941\u0917\u0924\u093E\u0928 \u092E\u093E\u0907\u0917\u094D\u0930\u0947\u0936\u0928', '\u092D\u0941\u0917\u0924\u093E\u0928', '\u092D\u0941\u0917\u0924\u093E\u0928 \u092E\u093E\u0907\u0917\u094D\u0930\u0947\u0936\u0928 \u0915\u093E \u0928\u0947\u0924\u0943\u0924\u094D\u0935', '\u0935\u093F\u092B\u0932\u0924\u093E\u090F\u0902 \u0918\u091F\u093E\u0908\u0902', ['\u092D\u0941\u0917\u0924\u093E\u0928']);

    const ruTokens = tokenize('\u0420\u0430\u0441\u0441\u043A\u0430\u0436\u0438\u0442\u0435 \u043E \u043C\u0438\u0433\u0440\u0430\u0446\u0438\u0438 \u043F\u043B\u0430\u0442\u0435\u0436\u0435\u0439');
    const hiTokens = tokenize('\u092E\u0941\u091D\u0947 \u092D\u0941\u0917\u0924\u093E\u0928 \u092E\u093E\u0907\u0917\u094D\u0930\u0947\u0936\u0928 \u0915\u0947 \u092C\u093E\u0930\u0947 \u092E\u0947\u0902 \u092C\u0924\u093E\u090F\u0902');

    tokenize('\u041C\u0438\u0433\u0440\u0430\u0446\u0438\u044F').length > 0 && tokenize('\u092D\u0941\u0917\u0924\u093E\u0928').length > 0
      ? pass('match-star: non-Latin text produces tokens (#2847)')
      : fail('match-star: non-Latin text still tokenizes to nothing');

    score(ru, ruTokens, []) > 0 && score(hi, hiTokens, []) > 0
      ? pass('match-star: a story matches a question in its own language (#2847)')
      : fail(`match-star: same-language match still scores 0 (ru=${score(ru, ruTokens, [])}, hi=${score(hi, hiTokens, [])})`);

    // The widening must not make everything match everything.
    score(ru, tokenize('\u0420\u0430\u0441\u0441\u043A\u0430\u0436\u0438\u0442\u0435 \u043E \u043D\u0430\u0439\u043C\u0435 \u043A\u043E\u043C\u0430\u043D\u0434\u044B'), []) === 0
      ? pass('match-star: an unrelated same-language question still scores 0 (#2847)')
      : fail('match-star: widening made an unrelated question match');

    // Devanagari matras must survive; without \p{M} they become spaces.
    tokenize('\u092D\u0941\u0917\u0924\u093E\u0928')[0] === '\u092D\u0941\u0917\u0924\u093E\u0928'
      ? pass('match-star: Devanagari matras survive tokenization (#2847)')
      : fail(`match-star: matras stripped — token came back as ${JSON.stringify(tokenize('\u092D\u0941\u0917\u0924\u093E\u0928'))}`);
  }

  // src/interview/match-star.mjs file must exist (existsSync-guarded in the script itself)
  if (existsSync(join(ROOT, 'src/interview/match-star.mjs'))) {
    pass('src/interview/match-star.mjs: file present in repo root');
  } else {
    fail('src/interview/match-star.mjs: file missing from repo root');
  }

} catch (e) {
  fail(`match-star tests crashed: ${e.message}`);
}

// ── PREPARE-APPLICATION — ATS AUTO-FILL CONTRACT ────────────────

console.log('\n prepare-application: ATS auto-fill contract');

try {
  const src = readFile('src/cli/prepare-application.mjs');

  // Must not make any network requests
  if (!/\bfetch\s*\(/.test(src) && !/https?\.request/.test(src) && !/createConnection/.test(src)) {
    pass('prepare-application.mjs makes no network requests');
  } else {
    fail('prepare-application.mjs calls a network API — must be prefill-only, no POST');
  }

  // Must have concrete handler functions for all three ATS
  for (const fn of ['buildGreenhouseFields', 'buildAshbyFields', 'buildLeverFields']) {
    if (new RegExp(`function ${fn}`).test(src)) {
      pass(`prepare-application.mjs defines ${fn}`);
    } else {
      fail(`prepare-application.mjs missing concrete handler: ${fn}`);
    }
  }

  // EU Lever instance must be allowlisted in both the top-level host gate and
  // detectAts()'s LEV set — missing either one silently drops EU apply URLs.
  // Inspect the actual literals, not a raw source-wide substring count, so a
  // duplicate elsewhere (or a comment) can't mask a missing entry in either one.
  const allowedHostsLiteral = src.match(/const ALLOWED_HOSTS = new Set\(\[([\s\S]*?)\]\)/)?.[1] || '';
  const levLiteral = src.match(/const LEV = new Set\(\[([^\]]*)\]\)/)?.[1] || '';
  const allowedHostsOk = /jobs\.eu\.lever\.co/.test(allowedHostsLiteral);
  const levOk = /jobs\.eu\.lever\.co/.test(levLiteral);
  if (allowedHostsOk && levOk) {
    pass('prepare-application.mjs allowlists jobs.eu.lever.co in ALLOWED_HOSTS and detectAts() LEV set');
  } else {
    const missing = [!allowedHostsOk && 'ALLOWED_HOSTS', !levOk && 'LEV'].filter(Boolean).join(', ');
    fail(`prepare-application.mjs missing jobs.eu.lever.co from: ${missing}`);
  }

  // Must read config/profile.yml
  if (/config\/profile\.yml/.test(src)) {
    pass('prepare-application.mjs reads config/profile.yml');
  } else {
    fail('prepare-application.mjs does not read config/profile.yml');
  }

  // Must restrict PDF to output/ directory — either the legacy startsWith
  // prefix check or the path.relative() containment guard counts.
  if (/output[^'"`\n]*startsWith|startsWith.*output|relative\(outputDir/.test(src)) {
    pass('prepare-application.mjs restricts PDF path to output/');
  } else {
    fail('prepare-application.mjs missing output/ directory restriction for --pdf');
  }

  // Must enforce https-only
  if (/protocol.*https:|https:.*protocol/.test(src)) {
    pass('prepare-application.mjs enforces https-only URLs');
  } else {
    fail('prepare-application.mjs missing https enforcement');
  }

  // Must not reference old script name
  if (!/submit-resume/.test(src)) {
    pass('prepare-application.mjs does not reference old submit-resume name');
  } else {
    fail('prepare-application.mjs still references submit-resume');
  }

  // package.json must expose prepare:application, not submit:resume
  const pkg = readFile('package.json');
  if (/prepare.application.*prepare-application\.mjs/.test(pkg)) {
    pass('package.json exposes prepare:application script');
  } else {
    fail('package.json missing prepare:application script pointing to prepare-application.mjs');
  }
  if (!/submit.resume/.test(pkg)) {
    pass('package.json does not reference removed submit-resume.mjs');
  } else {
    fail('package.json still references removed submit-resume.mjs');
  }
} catch (e) {
  fail(`prepare-application contract check crashed: ${e.message}`);
}

