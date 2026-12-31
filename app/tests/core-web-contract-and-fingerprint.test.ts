// tests/core-web-contract-and-fingerprint.test.ts — the core↔web contract
// freeze (#2185/#2249/#2282/#2369/#2666: tracker header, scan-history TSV
// prefix, canonical status ids across every web status list, cadence
// defaults, onboarding prereqs, report block structure, pdf write-scope
// guard, company-key normalizer parity between core and web mirror),
// offer-prep's describe-never-judge posture freeze (#1634), and
// fingerprint-core.mjs's JD cross-listing detection (#1597, incl. the
// scan-history fingerprint column).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { pass, fail, warn, ROOT } from './helpers.mjs';

// ── 54. _http.mjs — error messages are status code + reason phrase only ──
// WAF challenge pages (seen live: Workday 429s) carry no actionable text —
// whether it's raw HTML markup or a human-readable challenge page ("Security
// Check ... Support ID: ... Client IP: ..."), neither tells the caller
// anything useful. The status code and its standard reason phrase carry the
// signal instead; the raw body is still attached as err.body for callers
// that parse it (providers/glints.mjs does, for its own error detail
// extraction).

console.log('\n54. _http.mjs — error message is status + reason phrase only');

try {
  const { fetchJson } = await import(pathToFileURL(join(ROOT, 'providers/_http.mjs')).href);
  const originalFetch = globalThis.fetch;

  const mockFetch = (status, statusText, body, headers = {}) => async () => ({
    ok: false,
    status,
    statusText,
    text: async () => body,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  });

  try {
    globalThis.fetch = mockFetch(429, 'Too Many Requests', '<!DOCTYPE html><html><body><style>body{color:red}</style>Security Check Enable JavaScript and cookies to continue Support ID: 0000000000000000 – Client IP: 203.0.113.42</body></html>', { 'content-type': 'text/html; charset=utf-8' });
    let err;
    try { await fetchJson('https://example.com/api'); } catch (e2) { err = e2; }
    if (err?.message === 'HTTP 429 Too Many Requests') {
      pass('_http.mjs builds the error message from status + reason phrase only');
    } else {
      fail(`error message = ${JSON.stringify(err?.message)}, expected "HTTP 429 Too Many Requests"`);
    }
    if (err && !/Security Check|Support ID|Client IP|<style>|<html/i.test(err.message)) {
      pass('_http.mjs excludes the response body from the error message entirely (HTML or plain text)');
    } else {
      fail(`error message should not contain any body text: ${JSON.stringify(err?.message)}`);
    }
    if (err?.status === 429) pass('_http.mjs sets err.status from the response');
    else fail(`err.status = ${JSON.stringify(err?.status)}, expected 429`);
    if (err?.body?.includes('Support ID')) {
      pass('_http.mjs still attaches the raw body as err.body for callers that need it (e.g. providers/glints.mjs)');
    } else {
      fail(`err.body missing or altered: ${JSON.stringify(err?.body)}`);
    }

    // No statusText available (some mocked/edge responses omit it) — falls
    // back to just the status code, no trailing space or "undefined".
    globalThis.fetch = mockFetch(503, '', 'irrelevant body');
    let noReasonErr;
    try { await fetchJson('https://example.com/api'); } catch (e2) { noReasonErr = e2; }
    if (noReasonErr?.message === 'HTTP 503') {
      pass('_http.mjs falls back to just the status code when statusText is empty');
    } else {
      fail(`error message = ${JSON.stringify(noReasonErr?.message)}, expected "HTTP 503"`);
    }

    // Retry-After header is captured onto the error for callers (workday.mjs) to use.
    globalThis.fetch = mockFetch(429, 'Too Many Requests', '', { 'retry-after': '7' });
    let retryAfterErr;
    try { await fetchJson('https://example.com/api'); } catch (e2) { retryAfterErr = e2; }
    if (retryAfterErr?.retryAfter === '7') pass('_http.mjs captures the Retry-After header onto the error');
    else fail(`err.retryAfter = ${JSON.stringify(retryAfterErr?.retryAfter)}, expected "7"`);
  } finally {
    globalThis.fetch = originalFetch;
  }
} catch (e) {
  fail(`_http.mjs error message tests crashed: ${e.message}`);
}

// ── 55. CORE↔WEB CONTRACT FREEZE ────────────────────────────────
// The first-party web (web/) READS these exact core formats. This section
// freezes each surface's canonical shape: a PR that changes a surface must
// ALSO edit these assertions, which makes the change loud in the diff and
// forces the web-coordination step (prefer ADDITIVE — append new columns/
// statuses/blocks at the end; renaming, removing or reordering is BREAKING
// and needs the web updated in lockstep).
console.log('\n55. Core↔web contract freeze');
try {
  // 55.1 tracker header (tracker.ts HEADER → web readApplications)
  const trackerSrc = readFileSync(join(ROOT, 'src/tracker/service.ts'), 'utf-8');
  const CANONICAL_TRACKER_HEADER = '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |';
  if (trackerSrc.includes(CANONICAL_TRACKER_HEADER)) {
    pass('tracker.ts writes the canonical 9-col applications.md header');
  } else {
    fail('tracker.ts no longer writes the canonical 9-col header — BREAKING for the web reader; coordinate web/ in lockstep');
  }

  // 55.2 scan-history.tsv header prefix (now lib/scan-history-store.mjs's
  // TSV_COLUMNS — ADR-0007 moved scan-history into PostgreSQL test database, but
  // renderTsvText() still reconstructs this exact column order/prefix for
  // web whats-new + first_seen map, so the contract this check freezes is
  // unchanged; only where the literal columns live moved.)
  const { TSV_COLUMNS: scanHistoryColumns } = await import(pathToFileURL(join(ROOT, 'lib', 'scan-history-store.mjs')).href);
  const SCAN_HISTORY_PREFIX = ['url', 'first_seen', 'portal', 'title', 'company', 'status', 'location'];
  if (SCAN_HISTORY_PREFIX.every((col, i) => scanHistoryColumns[i] === col)) {
    pass('lib/scan-history-store.mjs keeps the canonical 7-col prefix (append-only beyond it)');
  } else {
    fail('scan-history TSV_COLUMNS prefix changed — BREAKING for web readers; appending new columns at the END is the additive path');
  }

  // 55.3 canonical statuses (templates/states.yml → web status pills/actions)
  const statesSrc = readFileSync(join(ROOT, 'templates', 'states.yml'), 'utf-8');
  // Every id in states.yml, hardcoded ON PURPOSE — deriving this list from the
  // file it guards would make the check vacuous. It protected only 6 of the 9,
  // so `responded`, `skip` and `hired` could be deleted from states.yml and this
  // check still passed while claiming it "keeps every canonical status id".
  // 55.3b below reads states.yml dynamically, so it inherits any such loss
  // instead of catching it: with `hired` removed both checks went green while
  // set-status.ts would reject the terminal-success state as invalid.
  const CANONICAL_STATE_IDS = ['evaluated', 'applied', 'responded', 'interview', 'offer', 'hired', 'rejected', 'discarded', 'skip'];
  const missingStates = CANONICAL_STATE_IDS.filter((s) => !new RegExp(`^  - id: ${s}$`, 'm').test(statesSrc));
  if (missingStates.length === 0) {
    pass('templates/states.yml keeps every canonical status id (new ids may be appended)');
  } else {
    fail(`templates/states.yml lost canonical status id(s): ${missingStates.join(', ')} — BREAKING for the web status mapping`);
  }

  // 55.3b Every web status list must carry every canonical state. states.yml is
  // the source of truth; the web keeps FOUR hardcoded copies (title-case canonical
  // lists + UPPERCASE tab/stage lists). `Hired` (#2050) had silently drifted out
  // of ALL of them — a landed job was unsettable, uncounted in the funnel, and a
  // gray "unknown" dot (#2249). Cross-check each so a future core state can't
  // vanish from the dashboard again. Analytics counts the statuses the database
  // holds, so it keeps no list.
  const stateLabels = [...statesSrc.matchAll(/^\s+label:\s*"?([A-Za-z]+)"?\s*$/gm)].map((m) => m[1]);
  const webStatusLists = [
    { file: 'web/src/lib/format.ts', re: /CANONICAL_STATES\s*=\s*\[([\s\S]*?)\]/, upper: false },
    { file: 'web/src/app/actions/registry.ts', re: /CANON_STATUS\s*=\s*\[([\s\S]*?)\]/, upper: false },
    { file: 'web/src/app/actions/registry.ts', re: /TAB_VALUES\s*=\s*\[([\s\S]*?)\]/, upper: true },
    { file: 'web/src/components/pipeline-view.tsx', re: /TABS\s*=\s*\[([\s\S]*?)\]/, upper: true },
    // The states ACL used to be checked here too. It moved to its own block
    // below, because it now has TWO valid shapes and this table only knows one.
  ];
  if (stateLabels.length > 0) {
    const drift = [];
    for (const { file, re, upper } of webStatusLists) {
      const p = join(ROOT, file);
      if (!existsSync(p)) continue;
      const block = readFileSync(p, 'utf-8').match(re)?.[1] ?? '';
      const present = new Set([...block.matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1]));
      const want = upper ? stateLabels.map((l) => l.toUpperCase()) : stateLabels;
      const missing = want.filter((l) => !present.has(l));
      if (missing.length) drift.push(`${file} (${missing.join(', ')})`);
    }
    if (drift.length === 0) {
      pass('every web status list covers all canonical states from states.yml (#2249)');
    } else {
      fail(`web status list(s) missing canonical state(s) — dashboard can't set/count them (#2249): ${drift.join(' | ')}`);
    }

    // 55.3b+ the degraded-path FALLBACK in the states ACL (scope-ui's
    // find, #2282). It promised to mirror states.yml, drifted to 8 states
    // while the live path had 9, and later to 31 missing aliases (#2705).
    //
    // TWO shapes are correct and this asserts both, because the earlier
    // version asserted only the first and therefore turned a genuine
    // improvement into a red build: either (a) the literal table is present
    // and complete, or (b) there is NO table because the fallback derives
    // from CANONICAL_STATES, which the check above already freezes against
    // states.yml. Deriving from something already frozen beats guarding a
    // copy — the copy you delete cannot drift.
    //
    // The shape that must never pass is a literal table that is INCOMPLETE.
    // That is the only one that fails silently: a state missing from the
    // fallback reads exactly like a state the product does not have.
    const aclPath = join(ROOT, 'web', 'src', 'lib', 'core', 'states.ts');
    if (existsSync(aclPath)) {
      const aclSrc = readFileSync(aclPath, 'utf-8');
      const literal = aclSrc.match(/const FALLBACK[^=]*=\s*\[([\s\S]*?)\n\];/)?.[1];
      if (literal !== undefined) {
        const present = new Set([...literal.matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1]));
        const missing = stateLabels.filter((l) => !present.has(l));
        if (missing.length) {
          fail(`states ACL FALLBACK is missing canonical state(s) it claims to mirror (#2282): ${missing.join(', ')}`);
        } else {
          pass('states ACL FALLBACK carries every canonical state (#2282)');
        }
        // Assert the ASSIGNMENT, not the appearance of the name. `/CANONICAL_STATES/`
        // over the whole file was satisfied by the header COMMENT, i.e. by prose,
        // and worse: the literal regex above is a brittle syntactic match (that
        // exact name, that exact shape), so routing its miss here flipped its
        // failure direction from red to green. A reformat or a rename would have
        // passed silently with seven states unaccounted for. A future legitimate
        // form (`= buildFrom(CANONICAL_STATES)`) fails this on purpose: widening
        // the guard should be a decision, not a silence. (scope-ui's find.)
      } else if (/const FALLBACK[^=]*=\s*CANONICAL_STATES\b/.test(aclSrc)) {
        pass('states ACL fallback derives from the frozen CANONICAL_STATES instead of copying states.yml (#2282)');
      } else {
        fail('states ACL has neither a complete FALLBACK table nor a derivation from CANONICAL_STATES — the degraded path can now drift unwatched (#2282)');
      }
    }

    // The assistant preamble also enumerates the states in PROSE (the setStatus
    // list + the filterPipeline tab enum). Those drift the same way — the AI
    // couldn't offer to set/filter by Hired — so check them too (#2249).
    const assistantPath = join(ROOT, 'web', 'src', 'app', 'api', 'assistant', 'route.ts');
    if (existsSync(assistantPath)) {
      const src = readFileSync(assistantPath, 'utf-8');
      const proseChecks = [
        { name: 'setStatus canonical-states list', text: src.match(/Canonical states:\s*([^.]*)\./)?.[1] ?? '', upper: false },
        { name: 'filterPipeline tab enum', text: src.match(/tab ∈\s*([^;]*);/)?.[1] ?? '', upper: true },
      ];
      const proseDrift = [];
      for (const { name, text, upper } of proseChecks) {
        const want = upper ? stateLabels.map((l) => l.toUpperCase()) : stateLabels;
        const missing = want.filter((l) => !new RegExp(`\\b${l}\\b`).test(text));
        if (missing.length) proseDrift.push(`${name} (${missing.join(', ')})`);
      }
      if (proseDrift.length === 0) {
        pass('assistant preamble prose enumerates every canonical state (#2249)');
      } else {
        fail(`assistant preamble missing canonical state(s) in prose (#2249): ${proseDrift.join(' | ')}`);
      }
    }
  }

  // 55.3c the cadence copy is GONE — the web now derives its baseline from the
  // core (#2369). Two halves: the core must still EMIT the pure defaults that
  // the web's /api/followups/cadence reads, and the web must not quietly
  // reintroduce a local table (a fallback copy drifts exactly like the original
  // did — states.ts FALLBACK, #2282).
  {
    // Assert the EMITTED payload, not just the source text: a regex over the
    // source proves the literal is present, not that the contract the web
    // parses is intact. analyzeFromContent() is the same code path --json
    // prints, driven from strings so it needs no tracker on disk.
    const { analyzeFromContent, DEFAULT_CADENCE } = await import(pathToFileURL(join(ROOT, 'src/followup/cadence.ts')).href);
    const emitted = analyzeFromContent(
      '# Applications Tracker\n\n| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 1 | 2026-06-01 | Acme | Engineer | 4.2/5 | Applied | ❌ | [1](../reports/001-acme.md) | t |\n',
      '',
    );
    const defaults = emitted?.cadenceDefaults;
    const cadKeys = Object.keys(DEFAULT_CADENCE);
    const schemaOk = defaults && typeof defaults === 'object'
      && cadKeys.length > 0
      && cadKeys.every((k) => Number.isInteger(defaults[k]) && defaults[k] >= 0)
      && Object.keys(defaults).length === cadKeys.length;
    if (schemaOk) {
      pass('followup-cadence --json emits a complete integer cadenceDefaults for the web to derive from (#2369)');
    } else {
      fail(`cadenceDefaults payload broken — the web cadence form loses its baseline (#2369): ${JSON.stringify(defaults)}`);
    }
    // Every key the web maps must exist under the core's un-suffixed spelling.
    const webKeys = ['applied_first_days', 'applied_subsequent_days', 'applied_max_followups', 'responded_initial_days', 'responded_subsequent_days', 'interview_thankyou_days'];
    const mapped = webKeys.every((k) => {
      const coreKey = k === 'applied_max_followups' ? k : k.replace(/_days$/, '');
      return Number.isInteger(defaults?.[coreKey]);
    });
    if (mapped) {
      pass('every web PROFILE_CADENCE_KEY maps onto a core cadenceDefaults key (#2369)');
    } else {
      fail('the web _days key mapping no longer lines up with the core cadenceDefaults keys (#2369)');
    }
    const webFollowups = join(ROOT, 'web', 'src', 'lib', 'followups.ts');
    if (existsSync(webFollowups)) {
      const webSrc = readFileSync(webFollowups, 'utf-8');
      if (!/export const CADENCE_DEFAULTS/.test(webSrc)) {
        pass('web/src/lib/followups.ts keeps no hand-copied cadence table (#2369)');
      } else {
        fail('CADENCE_DEFAULTS was reintroduced in web/src/lib/followups.ts — derive from the core instead (#2369)');
      }
    }
  }

  // 55.3d the web onboarding banner's prereq list must match doctor.ts.
  // doctorState() in web/src/lib/scope.ts hand-copies USER_LAYER_PREREQS
  // as a deliberate fast-path (server components can't execFile doctor per
  // render) — if the core gains a fifth prereq, the banner silently stops
  // asking for it and the user believes they're configured. Same mechanism as
  // #2282, different symptom (scope-ui's census, 31-jul).
  {
    const corePrereqBlock = readFileSync(join(ROOT, 'src/cli/doctor.ts'), 'utf-8')
      .match(/const USER_LAYER_PREREQS = \[([\s\S]*?)\n\];/)?.[1] ?? '';
    const corePrereqs = [...corePrereqBlock.matchAll(/path:\s*'([^']+)'/g)].map((m) => m[1]);
    const webDoctorPath = join(ROOT, 'web', 'src', 'lib', 'scope.ts');
    if (corePrereqs.length > 0 && existsSync(webDoctorPath)) {
      const webPrereqBlock = readFileSync(webDoctorPath, 'utf-8')
        .match(/const prereqs[^=]*=\s*\[([\s\S]*?)\n\s*\];/)?.[1] ?? '';
      const webPrereqs = new Set([...webPrereqBlock.matchAll(/\[\s*"([^"]+)"/g)].map((m) => m[1]));
      const missingPrereqs = corePrereqs.filter((p) => !webPrereqs.has(p));
      if (missingPrereqs.length === 0 && webPrereqs.size === corePrereqs.length) {
        pass('web doctorState prereqs match doctor.ts USER_LAYER_PREREQS (#2369)');
      } else {
        fail(`web onboarding prereqs drifted from doctor.ts (#2369): missing=[${missingPrereqs.join(', ')}] webCount=${webPrereqs.size} coreCount=${corePrereqs.length}`);
      }
    }
  }

  // 55.4 report format blocks (modes/oferta.md → web report parser)
  const ofertaSrc = readFileSync(join(ROOT, 'modes', 'oferta.md'), 'utf-8');
  const REPORT_BLOCKS = ['Block A', 'Block B', 'Block C', 'Block D', 'Block E', 'Block F', 'Block G'];
  const missingBlocks = REPORT_BLOCKS.filter((b) => !ofertaSrc.includes(`## ${b} `));
  if (missingBlocks.length === 0) {
    pass('modes/oferta.md keeps the A-G report block structure (new blocks may be appended)');
  } else {
    fail(`modes/oferta.md lost report block(s): ${missingBlocks.join(', ')} — BREAKING for the web report view`);
  }

  // 55.5 cross-check: the web parser still speaks the same column names
  const webParserPath = join(ROOT, 'web', 'src', 'lib', 'scope.ts');
  if (existsSync(webParserPath)) {
    const webSrc = readFileSync(webParserPath, 'utf-8');
    const ESSENTIAL_COLS = ['Company', 'Role', 'Score', 'Status'];
    const missingCols = ESSENTIAL_COLS.filter((c) => !webSrc.toLowerCase().includes(c.toLowerCase()));
    if (missingCols.length === 0) {
      pass('web/src/lib/scope.ts still references the essential tracker columns');
    } else {
      fail(`web parser no longer references column(s): ${missingCols.join(', ')} — core and web drifted`);
    }
  } else {
    warn('web/src/lib/scope.ts not found — web layer moved? update contract freeze section');
  }

  // 55.6 pdf mode must never hand the agent write access (#2185).
  // The web's "pdf" agent tailors content and nothing else: it emits the CV
  // through a <<cv-html>> envelope and the BACKEND writes every file. A write
  // grant here would be unscoped, so a prompt injection in a posting or report
  // (both enter that agent's context) could redirect it at cv.md.
  //
  // Asserted on VALUES — the built argv and the built prompt. FIVE source-text
  // versions of this guard were defeated by rewriting route.ts around them (see
  // web/src/lib/claude-invocation.mjs's header). The run route only queues the task;
  // web/src/lib/queue/cli-args.ts owns the argv and run-cli.ts spawns it. The one
  // structural rule left is that neither the route nor the spawner may spell a tool
  // flag itself, which is what stops an inline argv from hiding beside the owner.
  //
  // In the REQUIRED suite on purpose: web-ci.yml is informative-only, so asserting
  // this only there would gate nothing. Importing is safe — these are
  // dependency-free ESM modules and the root suite runs on Node >= 18.
  const webLib = join(ROOT, 'web', 'src', 'lib');
  const runRoutePath = join(ROOT, 'web', 'src', 'app', 'api', 'run', 'route.ts');
  if (!existsSync(webLib)) {
    // Expected for a data-only install: web/ is absent.
    warn('web/ not present in this checkout — skipping the pdf write-scope freeze (#2185)');
  } else {
    // web/ IS here, so a missing file means a move, not an absence — fail rather
    // than skip, because a skip is how this freeze would silently stop guarding.
    const required = {
      'claude-invocation.mjs': join(webLib, 'claude-invocation.mjs'),
      'cv-envelope.mjs': join(webLib, 'cv-envelope.mjs'),
      'run-prompts.mjs': join(webLib, 'run-prompts.mjs'),
      'api/run/route.ts': runRoutePath,
      'queue/cli-args.ts': join(webLib, 'queue', 'cli-args.ts'),
      'queue/run-cli.ts': join(webLib, 'queue', 'run-cli.ts'),
    };
    const missing = Object.entries(required).filter(([, f]) => !existsSync(f)).map(([name]) => name);
    if (missing.length > 0) {
      fail(`web/ exists but ${missing.join(', ')} is missing — the #2185 write-scope freeze cannot verify (was it moved?)`);
    } else {
      let invocation;
      let prompts;
      try {
        invocation = await import(pathToFileURL(required['claude-invocation.mjs']).href);
        prompts = await import(pathToFileURL(required['run-prompts.mjs']).href);
        // Imported for its side effect of resolving: run-prompts pulls cv-envelope
        // for CV_ENVELOPE_INSTRUCTION, so a break there would surface here anyway,
        // but naming it keeps the failure message specific.
        await import(pathToFileURL(required['cv-envelope.mjs']).href);
      } catch (err) {
        fail(`web pdf write-scope modules could not be imported (${err.message}) — the #2185 freeze cannot verify`);
      }
      // The web unit suites themselves (including the #2185 write-scope units) are run by `npm run test:web`
      // (tests/web/**, discovered by glob and proven reachable by tests/architecture/web-discovery.test.ts). They
      // used to be spawned from here as a second copy, because web-ci.yml was informative-only; the canonical test
      // layout (Taiga Story #434) gives them their own runner, so this suite keeps only the value assertions below,
      // which still name the #2185 signal if the web suites are ever trimmed.

      if (invocation && prompts) {
        const { claudeCliArgs, argValue, toolNames, grantsWriteCapability, WRITE_CAPABLE_TOOLS } = invocation;
        const pdfArgs = claudeCliArgs({ kind: 'pdf', prompt: 'freeze-probe' });
        const allowed = argValue(pdfArgs, '--allowedTools');
        const disallowed = argValue(pdfArgs, '--disallowedTools');

        if (!grantsWriteCapability({ allowed, disallowed })) {
          pass('web pdf command line grants no write-capable tool (#2185)');
        } else {
          const granted = WRITE_CAPABLE_TOOLS.filter((t) => toolNames(allowed).includes(t));
          fail(`web pdf command line grants write access via ${granted.join(', ')} — an unscoped write grant is the #2185 hole`);
        }

        // Denied by name, not merely omitted: --permission-mode acceptEdits exists
        // to auto-approve edit tools, so "unmentioned" is the one status a
        // file-writing tool must never have.
        const undenied = WRITE_CAPABLE_TOOLS.filter((t) => !toolNames(disallowed).includes(t));
        if (undenied.length === 0) {
          pass('web pdf command line explicitly denies every write-capable tool (#2185)');
        } else {
          fail(`web pdf command line no longer denies ${undenied.join(', ')} — #2172/#2185 guardrail weakened`);
        }

        // EVERY kind, not just pdf: a write tool that is neither allowed nor denied
        // can still be auto-approved by --permission-mode acceptEdits, and a
        // pdf-only probe let exactly that ship for the persisting kinds.
        const unmentioned = [];
        for (const kind of invocation.KNOWN_KINDS) {
          const scope = invocation.toolScopeFor(kind);
          const named = [...toolNames(scope.allowed), ...toolNames(scope.disallowed)];
          for (const tool of WRITE_CAPABLE_TOOLS) {
            if (!named.includes(tool)) unmentioned.push(`${kind}:${tool}`);
          }
        }
        if (unmentioned.length === 0) {
          pass('web tool scopes leave no write-capable tool unmentioned for any kind (#2185)');
        } else {
          fail(`web tool scopes leave ${unmentioned.join(', ')} neither allowed nor denied — acceptEdits may auto-approve them (#2185)`);
        }

        // The PROMPT is asserted by run-prompts.test.mjs, which this section already
        // runs above — restating its regexes here would be two copies of one intent.
        // What is checked here is only what that suite cannot see: that the shipped
        // prompt is the one the route actually sends (below).
        // Every job kind must leave the argv owner exactly as claudeCliArgs built it: a
        // remapped kind (pdf given the persisting scope of evaluate) once passed.
        const { cliArgs } = await import(pathToFileURL(required['queue/cli-args.ts']).href);
        const remapped = invocation.KNOWN_KINDS.filter((kind) =>
          JSON.stringify(cliArgs(kind, 'claude', { args: () => [] }, 'freeze-probe')) !==
          JSON.stringify(claudeCliArgs({ kind, prompt: 'freeze-probe' })));
        if (remapped.length === 0) {
          pass('web queue passes the claudeCliArgs command line through unchanged for every job kind (#2185)');
        } else {
          fail(`web queue changes the command line of ${remapped.join(', ')}, so the value checks above may not describe what ships (#2185)`);
        }

        // Strip comments with a scanner that respects string and template literals.
        // A `.replace(/\/\/.*$/, '')` per line also fires inside strings: a URL on the
        // same line as a tool flag deletes the flag, so a route spelling its own
        // --allowedTools would pass unnoticed. Only `//` OUTSIDE a literal is a comment.
        const stripJsComments = (src) => {
          let out = '';
          let quote = null;   // "'" | '"' | '`' when inside a literal
          let block = false;  // inside a /* */ comment
          let line = false;   // inside a // comment
          for (let i = 0; i < src.length; i++) {
            const c = src[i];
            const next = src[i + 1];
            if (line) { if (c === '\n') { line = false; out += c; } continue; }
            if (block) { if (c === '*' && next === '/') { block = false; i++; } continue; }
            if (quote) {
              // A backslash escapes the next character, so an escaped quote does not
              // close the literal and an escaped backslash does not escape what follows.
              if (c === '\\') { out += c + (next ?? ''); i++; continue; }
              if (c === quote) quote = null;
              out += c;
              continue;
            }
            if (c === '/' && next === '/') { line = true; continue; }
            if (c === '/' && next === '*') { block = true; i++; continue; }
            // A `/` here can also open a REGEX literal, and a quote inside one (say
            // /["']/) would otherwise flip the scanner into string state and swallow
            // the rest of the file. Distinguish regex from division the usual way:
            // regex can only follow an operator or an opener, never a value.
            if (c === '/') {
              const prev = out.replace(/\s+$/, '').slice(-1);
              if (prev === '' || '(,=:[!&|?{};+-*%~^<>'.includes(prev)) {
                out += c;
                for (i++; i < src.length; i++) {
                  const r = src[i];
                  out += r;
                  if (r === '\\') { out += src[i + 1] ?? ''; i++; continue; }
                  if (r === '[') { // a class can contain an unescaped `/`
                    for (i++; i < src.length && src[i] !== ']'; i++) {
                      out += src[i];
                      if (src[i] === '\\') { out += src[i + 1] ?? ''; i++; }
                    }
                    out += src[i] ?? '';
                    continue;
                  }
                  if (r === '/' || r === '\n') break;
                }
                continue;
              }
            }
            if (c === '"' || c === "'" || c === '`') { quote = c; out += c; continue; }
            out += c;
          }
          return out;
        };
        const spelled = ['api/run/route.ts', 'queue/run-cli.ts'].flatMap((name) => {
          const code = stripJsComments(readFileSync(required[name], 'utf-8'));
          return ['--allowedTools', '--disallowedTools', '--permission-mode']
            .filter((flag) => code.includes(flag))
            .map((flag) => `${name} spells ${flag}`);
        });
        if (spelled.length === 0) {
          pass('web run route and CLI spawner spell no tool flag of their own (#2185)');
        } else {
          fail(`${spelled.join(', ')}, so the value checks above may not describe what pdf actually ships (#2185)`);
        }
      }
    }
  }

  // 55.7 The company/role matching key: core vs the web's declared mirror (#2666).
  //
  // The browser cannot reach the user's checkout, so web/src/lib/core/
  // normalize-text-key.mjs is a COPY by necessity, declared as such. A conscious
  // copy without an assertion is exactly the failure this repo has now hit five
  // times (states.ts, CADENCE_DEFAULTS, doctor prereqs, the #2590 cache, and the
  // three divergent company norms of #2666 itself).
  //
  // Compare CORE vs MIRROR, not core vs the derived path: the derived path
  // imports the core, so it CANNOT diverge — asserting on it would guard the one
  // thing that cannot break while ignoring the one that can. The mirror is also
  // the path nobody exercises in normal operation (it only runs on a partial
  // checkout), which is precisely why it needs a test rather than usage.
  //
  // Expected values are DERIVED from the core, never hand-written: a hand-written
  // expectation would freeze today's answer and stop tracking the source.
  const corpusPath = join(ROOT, 'tests', 'fixtures', 'company-key-corpus.json');
  const mirrorPath = join(ROOT, 'web', 'src', 'lib', 'core', 'normalize-text-key.mjs');
  if (!existsSync(join(ROOT, 'web', 'src'))) {
    warn('web/ not present in this checkout — skipping the company-key parity freeze (#2666)');
  } else if (!existsSync(corpusPath) || !existsSync(mirrorPath)) {
    // web/ IS here, so a missing file is a move, not an absence. Failing rather
    // than skipping: a skip is how this freeze would quietly stop guarding.
    fail(`web/ exists but ${!existsSync(corpusPath) ? 'tests/fixtures/company-key-corpus.json' : 'web/src/lib/core/normalize-text-key.mjs'} is missing — the #2666 key parity cannot verify (moved?)`);
  } else {
    try {
      const corpus = JSON.parse(readFileSync(corpusPath, 'utf-8'));
      const core = await import(pathToFileURL(join(ROOT, 'src/tracker/parse.mjs')).href);
      const mirror = await import(pathToFileURL(mirrorPath).href);
      const coreFn = core.normalizeTextKey, mirrorFn = mirror.normalizeTextKey;
      if (typeof coreFn !== 'function' || typeof mirrorFn !== 'function') {
        fail('normalizeTextKey is not exported by the core and/or the web mirror — the #2666 parity cannot verify');
      } else {
        // undefined cannot be written in JSON but is a real input (a missing
        // cell), and it is half of the null/undefined bug — so it is appended here.
        const inputs = [...corpus.cases.map((c) => c.input), undefined];
        const drift = [];
        for (const sep of ['', ' ']) {
          for (const input of inputs) {
            const a = coreFn(input, sep), b = mirrorFn(input, sep);
            if (a !== b) drift.push(`${JSON.stringify(input)} sep=${JSON.stringify(sep)}: core=${JSON.stringify(a)} mirror=${JSON.stringify(b)}`);
          }
        }
        if (drift.length === 0) {
          pass(`web company-key mirror matches the core on all ${inputs.length} corpus cases x2 separators (#2666)`);
        } else {
          fail(`web company-key mirror DRIFTED from the core — ${drift.length} case(s): ${drift.slice(0, 3).join(' | ')}`);
        }

        // 55.7b PAIR SEMANTICS — what parity alone cannot see.
        // The comparison above proves core and mirror AGREE. It says nothing
        // about whether they agree on the RIGHT answer: two identical wrong
        // implementations pass it silently. That is not hypothetical — on
        // 12-ago the Turkish dotted-I fix shipped as NFD → strip U+0307 → NFC,
        // which also decomposed the PRECOMPOSED dots of ż, ė and ġ and
        // collapsed Żubr/Zubr, Ėmė/Eme and Ġenerali/Generali. Both sides were
        // equally wrong, so parity stayed green and the corpus (which had no
        // dotted-letter case) could not fail either. Polish, Lithuanian and
        // Maltese employers silently became one key with their ASCII spelling.
        // These assertions fix the OUTCOME, not the implementation.
        const pairs = [
          // [a, b, mustMatch, why]
          ['İstanbul Tekstil', 'Istanbul Tekstil', true, 'Turkish dotted capital: the dot is an artifact of toLowerCase, not typed'],
          ['Türk İlaç', 'Türk Ilaç', true, 'same artifact mid-word'],
          ['Żubr', 'Zubr', false, 'Polish ż: the dot is a letter the user typed'],
          ['Ėmė', 'Eme', false, 'Lithuanian ė: same class as ż'],
          ['Ġenerali', 'Generali', false, 'Maltese ġ, and Generali is a different real company'],
          ['Škoda', 'Skoda', false, 'the original collision this key exists to prevent'],
          ['Nestlé', 'Nestle', false, 'accent typed by the user'],
          ['İŞ BANKASI', 'Is Bankasi', false, 'Ş is a different letter, not a casing artifact'],
        ];
        const wrong = [];
        for (const [a, b, mustMatch, why] of pairs) {
          const matched = coreFn(a, '') === coreFn(b, '');
          if (matched !== mustMatch) {
            wrong.push(`${JSON.stringify(a)} vs ${JSON.stringify(b)}: ${matched ? 'match' : 'differ'}, expected ${mustMatch ? 'match' : 'differ'} (${why})`);
          }
        }
        if (wrong.length === 0) {
          pass(`company-key pair semantics hold on all ${pairs.length} pairs (casing artifacts fold, typed marks do not)`);
        } else {
          fail(`company-key pair semantics BROKEN — ${wrong.length}: ${wrong.slice(0, 3).join(' | ')}`);
        }
        // Guard of the guard, in TWO directions, because each covers a hole the
        // other cannot see:
        //  (a) the RULES could regress in the core itself, and
        //  (b) the CORPUS could be thinned until the comparison above passes
        //      vacuously — "matches on all 0 cases" is a green that proves nothing.
        // (b) was found by mutation: deleting Škoda and 日本電産 from the corpus
        // left every check green, because (a) queries the core directly.
        const inputStrings = corpus.cases.map((c) => String(c.input));
        const mustCarry = ['Škoda', 'Koda', '日本電産', 'Nestlé'];
        const missing = mustCarry.filter((m) => !inputStrings.includes(m));
        const rulesHold = coreFn('Škoda', ' ') !== coreFn('Koda', ' ') && coreFn('日本電産', ' ') !== '';
        if (missing.length === 0 && corpus.cases.length >= 10 && rulesHold) {
          pass(`company-key corpus still carries its teeth (${corpus.cases.length} cases incl. the collision pair, rules hold) (#2666)`);
        } else if (!rulesHold) {
          fail('the company-key rules regressed: Škoda now collides with Koda and/or CJK keys to empty — this is the #2666 data-loss bug returning');
        } else {
          fail(`the company-key corpus lost its teeth: ${missing.length ? `missing ${missing.join(', ')}` : `only ${corpus.cases.length} cases left`} — the parity check above would pass without exercising the failure it exists for`);
        }
      }
    } catch (err) {
      fail(`company-key parity check could not run (${err.message}) — treat as unverified, not as passing (#2666)`);
    }
  }

  // 55.8 Where the key comes from, per surface (#2666, structural half).
  //
  // Shapes are NOT interchangeable: the server can reach the user's live core
  // (dynamic import via scopeRoot) and must derive from it; a "use client"
  // component physically cannot, so it imports the shared mirror. What none of
  // them may do is define a normalizer of its own — that is how three divergent
  // company keys shipped in the first place.
  //
  // The ASCII-class check is scoped to THESE THREE FILES on purpose. A repo-wide
  // grep for [^a-z0-9] measured 71% false positives (domain slugs, filename
  // slugs, a regex boundary class — all legitimate), and a check that shouts at
  // correct code gets silenced. Here the same expression would be the bug.
  const keySurfaces = [
    { file: join(ROOT, 'src', 'discovery', 'whats-new.ts'), needs: 'normalizeTextKey', how: 'derive from the live core' },
    { file: join(ROOT, 'web', 'src', 'components', 'explore', 'explorer-view.tsx'), needs: 'normalize-text-key', how: 'import the shared mirror (client cannot reach the core)' },
    { file: join(ROOT, 'web', 'src', 'app', 'actions', 'registry.ts'), needs: 'normalize-text-key', how: 'import the shared mirror' },
  ];
  if (existsSync(join(ROOT, 'web', 'src'))) {
    for (const { file, needs, how } of keySurfaces) {
      const name = file.slice(ROOT.length + 1);
      if (!existsSync(file)) { fail(`${name} is missing — the #2666 key-source freeze cannot verify (moved?)`); continue; }
      const src = readFileSync(file, 'utf-8');
      if (!src.includes(needs)) {
        fail(`${name} no longer references ${needs} — it must ${how}, never key company names on its own (#2666)`);
      } else if (src.split('\n')
        // Comment lines are stripped first: the honest fix for this bug ships a
        // comment WARNING against the pattern ("never [^a-z0-9]"), and flagging
        // that would punish the file for documenting its own trap. Measured:
        // this exact false positive fired on explorer-view.tsx the first time
        // this check ran. Line-level is proportionate here — the scope is three
        // known files, and a full JS parse to catch a block comment would be
        // more machinery than the risk deserves.
        .filter((l) => { const t = l.trimStart(); return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*'); })
        .some((l) => /\[\^a-z0-9\]/i.test(l))) {
        fail(`${name} contains an ASCII-only character class — that is the exact key that made "Škoda" collide with "Koda" and emptied CJK names (#2666)`);
      } else {
        pass(`${name} takes its matching key from the right place (#2666)`);
      }
    }
  }

} catch (e) {
  fail(`core↔web contract freeze section crashed: ${e.message}`);
}

// ── 55b. OFFER-PREP POSTURE FREEZE (#1634) ──────────────────────
// offer-prep's value AND its legal safety rest on describe-never-judge.
// This freezes that posture: if the mode text ever gains verdict language
// or drops a hard guard, CI fails loudly instead of the drift shipping.
console.log('\n55b. offer-prep posture freeze (#1634)');
try {
  const prepSrc = readFileSync(join(ROOT, 'modes', 'offer-prep.md'), 'utf-8');
  // Hard guards that must remain present (as written rules, not promises)
  const REQUIRED_GUARDS = [
    'never outputs "safe to sign"',
    'No online research',
    'Never state law from memory',
    'Never headless',
    'Untrusted input',
  ];
  const missingGuards = REQUIRED_GUARDS.filter((g) => !prepSrc.includes(g));
  if (missingGuards.length === 0) {
    pass('offer-prep keeps all five hard guards in the mode text');
  } else {
    fail(`offer-prep lost hard guard(s): ${missingGuards.join(' · ')} — the describe-never-judge posture is the mode's contract`);
  }
  // Verdict vocabulary must not appear as INSTRUCTION (outside the guard
  // sentences that ban it). Cheap heuristic: these phrases may only appear
  // on lines that also contain "never"/"not"/"NOT" (i.e. the prohibitions).
  const VERDICT_PHRASES = ['safe to sign', 'risky clause', 'red flag rating', 'severity score'];
  const offending = [];
  for (const line of prepSrc.split('\n')) {
    for (const p of VERDICT_PHRASES) {
      if (line.toLowerCase().includes(p) && !/never|not\b|no\b|prohibit|ban/i.test(line)) {
        offending.push(`"${p}" outside a prohibition: ${line.trim().slice(0, 70)}`);
      }
    }
  }
  if (offending.length === 0) {
    pass('offer-prep contains no verdict vocabulary outside prohibitions');
  } else {
    fail(`offer-prep verdict-drift: ${offending[0]}`);
  }
} catch (e) {
  fail(`offer-prep posture freeze crashed: ${e.message}`);
}

console.log('\n56. Fingerprint core — JD cross-listing detection (#1597)');
try {
  const { fingerprintText, similarity, findCrossListings, normalizeJdText, FINGERPRINT_MIN_TEXT } =
    await import(pathToFileURL(join(ROOT, 'src/scan/fingerprint.mjs')).href);

  // A realistic-length JD body (well past FINGERPRINT_MIN_TEXT).
  const baseJd = Array.from({ length: 40 }, (_, i) =>
    `requirement ${i}: build and operate distributed ingestion pipelines with strong ownership of reliability and observability`
  ).join('. ');

  const fp = fingerprintText(baseJd);
  if (/^[0-9a-f]{16}$/.test(fp)) pass('fingerprintText returns 16 hex chars for a real JD body');
  else fail(`fingerprintText returned ${JSON.stringify(fp)}`);
  if (fingerprintText(baseJd) === fp) pass('fingerprintText is deterministic');
  else fail('fingerprintText should be deterministic');

  if (fingerprintText('too short to mean anything') === '') {
    pass(`fingerprintText returns '' under ${FINGERPRINT_MIN_TEXT} normalized chars (no body → no signal)`);
  } else {
    fail('fingerprintText should refuse short texts');
  }

  // Degenerate case: passes the min-length gate but normalizes to <3 tokens
  // (e.g. an unspaced CJK body — one giant token), so no shingle is ever
  // hashed. Must return '' like other unfingerprintable inputs, not an
  // all-zero hash that would score 1.0 against every other degenerate body.
  const unspacedCjkJd = '当社は分散システムの構築と運用を担うシニアデータエンジニアを募集しています信頼性と可観測性に強いオーナーシップを持ちインジェストパイプラインを設計実装運用できる方を歓迎します'.repeat(3);
  const unrelatedBlob = 'x'.repeat(FINGERPRINT_MIN_TEXT + 50);
  if (fingerprintText(unspacedCjkJd) === '' && fingerprintText(unrelatedBlob) === '') {
    pass("fingerprintText returns '' when normalized text has <3 tokens (no shingles → no signal)");
  } else {
    fail(`fingerprintText emitted a fingerprint with <3 tokens: ${JSON.stringify(fingerprintText(unspacedCjkJd))}`);
  }
  if (similarity(fingerprintText(unspacedCjkJd), fingerprintText(unrelatedBlob)) < 0.92) {
    pass('two degenerate <3-token bodies never score as cross-listings');
  } else {
    fail('degenerate <3-token bodies matched each other at similarity ≥ 0.92');
  }

  // Agency re-post: same body, minor cosmetic edits (intro swapped, HTML added).
  const agencyJd = '<p>Our client, a market leader, is hiring!</p>' + baseJd.replace('requirement 3', 'requirement three');
  const simNear = similarity(fp, fingerprintText(agencyJd));
  if (simNear >= 0.92) pass(`near-verbatim re-post scores ≥ 0.92 (got ${simNear.toFixed(3)})`);
  else fail(`near-verbatim re-post scored ${simNear.toFixed(3)}, expected ≥ 0.92`);

  const otherJd = Array.from({ length: 40 }, (_, i) =>
    `duty ${i}: design compensation frameworks and partner with regional HR leadership on annual review cycles`
  ).join('. ');
  const simFar = similarity(fp, fingerprintText(otherJd));
  if (simFar < 0.85) pass(`unrelated JD scores below threshold (got ${simFar.toFixed(3)})`);
  else fail(`unrelated JD scored ${simFar.toFixed(3)}, expected < 0.85`);

  if (similarity(fp, '') === 0 && similarity('', '') === 0 && similarity(fp, 'zzzz') === 0) {
    pass('similarity treats empty/malformed fingerprints as non-matching');
  } else {
    fail('similarity should return 0 for empty/malformed fingerprints');
  }

  if (normalizeJdText('<b>Senior&nbsp;Engineer</b> https://x.co — (m/f/d)!') === 'senior engineer m f d') {
    pass('normalizeJdText strips tags, entities, URLs, punctuation');
  } else {
    fail(`normalizeJdText wrong: ${JSON.stringify(normalizeJdText('<b>Senior&nbsp;Engineer</b> https://x.co — (m/f/d)!'))}`);
  }

  // findCrossListings: different company within window matches; same company
  // (re-post, detect-reposts territory) and stale rows do not.
  const offers = [{ url: 'https://agency.example/j/1', company: 'Hays', title: 'Data Engineer', fingerprint: fp }];
  const history = [
    { url: 'https://acme.example/careers/9', dateStr: '2026-06-20', company: 'Acme', title: 'Data Engineer', fingerprint: fingerprintText(agencyJd) },
    { url: 'https://hays.example/j/0', dateStr: '2026-06-25', company: 'Hays', title: 'Data Engineer', fingerprint: fp },
    { url: 'https://old.example/j/2', dateStr: '2025-01-01', company: 'Globex', title: 'Data Engineer', fingerprint: fp },
    { url: 'https://nofp.example/j/3', dateStr: '2026-06-25', company: 'Initech', title: 'Data Engineer', fingerprint: '' },
  ];
  const found = findCrossListings(offers, history, { today: '2026-07-06' });
  if (found.length === 1 && found[0].row.company === 'Acme' && found[0].score >= 0.92) {
    pass('findCrossListings flags a different-company near-duplicate within the window');
  } else {
    fail(`findCrossListings returned ${JSON.stringify(found.map(m => ({ c: m.row.company, s: m.score })))}`);
  }
  if (findCrossListings([{ url: 'x', company: 'Hays', title: 't', fingerprint: '' }], history, { today: '2026-07-06' }).length === 0) {
    pass('findCrossListings skips offers without a fingerprint');
  } else {
    fail('findCrossListings should skip fingerprint-less offers');
  }
} catch (e) {
  fail(`fingerprint core tests crashed: ${e.message}`);
}

console.log('\n57. Scan history — fingerprint column (#1597)');
try {
  const { formatScanHistoryRow } = await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);
  const longJd = Array.from({ length: 40 }, (_, i) => `requirement ${i}: build reliable pipelines with observability`).join('. ');
  const withBody = formatScanHistoryRow(
    { url: 'https://x.example/j/1', source: 'lever', title: 'Data Engineer', company: 'Acme', location: 'Remote', description: longJd },
    '2026-07-06',
  );
  const cols = withBody.split('\t');
  if (cols.length === 12 && /^[0-9a-f]{16}$/.test(cols[7]) && cols[11] === 'acme') {
    pass('formatScanHistoryRow appends a fingerprint column for described offers');
  } else {
    fail(`formatScanHistoryRow columns: ${cols.length}, fingerprint=${JSON.stringify(cols[7])}`);
  }
  const withoutBody = formatScanHistoryRow(
    { url: 'https://x.example/j/2', source: 'greenhouse', title: 'Data Engineer', company: 'Acme', location: '' },
    '2026-07-06',
  );
  const cols2 = withoutBody.split('\t');
  if (cols2.length === 12 && cols2[7] === '' && cols2[11] === 'acme') {
    pass('formatScanHistoryRow leaves the fingerprint empty when no description is available');
  } else {
    fail(`formatScanHistoryRow (no body) columns: ${cols2.length}, last=${JSON.stringify(cols2[7])}`);
  }
} catch (e) {
  fail(`scan-history fingerprint tests crashed: ${e.message}`);
}
