// tests/llm-eval-prompt-cache.test.ts — openrouter-runner's portals drift
// guard and prompt-cache breakpoint (#1709), plus the host-gated/source-level
// prompt-cache wiring checks for openai-eval, gemini-eval, openai-tailor, and
// ollama-eval (all run on import, so asserted at source level).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { readFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { pass, fail, ROOT } from './helpers.mjs';

// ── 44. openrouter-runner — portals drift guard ─────────────────
console.log('\n44. openrouter-runner — portals drift guard');

try {
  const { parsePortals } = await import(pathToFileURL(join(ROOT, 'src/cli/eval/openrouter.ts')).href);
  const exampleYaml = readFileSync(join(ROOT, 'templates/portals.example.yml'), 'utf-8');
  const { companies, titleMatches } = parsePortals(exampleYaml);

  // The no-CLI runner must read the SAME canonical portals schema as scan.mjs
  // (tracked_companies[].api + title_filter.positive/negative). If the schema
  // drifts and the runner stops matching, this fails loudly — instead of the
  // runner silently scanning zero companies (the exact bug this guard prevents).
  if (companies.length > 0) pass(`runner parsePortals extracts ${companies.length} api-companies from the canonical portals schema`);
  else fail('runner parsePortals extracted 0 companies from templates/portals.example.yml — schema drift');

  if (companies.length > 0 && companies.every(c => c.name && c.api)) pass('each extracted company has a name and a JSON api endpoint');
  else fail(`runner companies missing name/api: ${JSON.stringify(companies.slice(0, 3))}`);

  if (titleMatches('AI Engineer') && !titleMatches('Forklift Operator')) {
    pass('runner titleMatches honors title_filter.positive/negative from the canonical schema');
  } else {
    fail(`runner titleMatches drift: "AI Engineer"=${titleMatches('AI Engineer')} "Forklift Operator"=${titleMatches('Forklift Operator')}`);
  }
} catch (e) {
  fail(`openrouter-runner portals drift guard crashed: ${e.message}`);
}

// ── 44b. openrouter-runner — prompt-cache breakpoint (#1709) ────
console.log('\n44b. openrouter-runner — prompt-cache breakpoint (#1709)');
try {
  const { buildCachedSystemMessage } = await import(pathToFileURL(join(ROOT, 'src/cli/eval/openrouter.ts')).href);
  const prefix = 'STATIC SYSTEM PREFIX — shared + profile + mode + cv';
  const msg = buildCachedSystemMessage(prefix);
  const block = msg?.content?.[0];
  // The static prefix must ride as a structured content block carrying an
  // ephemeral cache_control breakpoint, with the prompt text preserved verbatim
  // (caching must never alter what the model reads).
  if (
    msg.role === 'system' &&
    Array.isArray(msg.content) && msg.content.length === 1 &&
    block.type === 'text' && block.text === prefix &&
    block.cache_control && block.cache_control.type === 'ephemeral'
  ) {
    pass('buildCachedSystemMessage marks the static prefix with an ephemeral cache_control breakpoint, text unchanged (#1709)');
  } else {
    fail(`buildCachedSystemMessage shape wrong: ${JSON.stringify(msg)}`);
  }
} catch (e) {
  fail(`openrouter-runner prompt-cache test crashed: ${e.message}`);
}

// ── 44c. openai-eval — host-gated prompt-cache breakpoint (#1709) ────
// openai-eval.ts runs on import (arg parse + fetch), so it can't be imported to
// unit-test the helper — assert the host-gated shape at the source level.
console.log('\n44c. openai-eval — host-gated prompt-cache breakpoint (#1709)');
try {
  const src = readFileSync(join(ROOT, 'src/cli/eval/openai.ts'), 'utf-8');
  const checks = [
    // api.openai.com gets a plain-string system message (auto-caches; may reject the field)
    { name: 'openai-eval gates cache_control off for api.openai.com', re: /host === 'api\.openai\.com'\)\s*return\s*\{\s*role:\s*'system',\s*content:\s*prompt\s*\}/ },
    // other OpenAI-compatible hosts get the ephemeral cache_control breakpoint, text preserved
    { name: 'openai-eval sends an ephemeral cache_control breakpoint to compatible gateways', re: /text:\s*prompt,\s*cache_control:\s*\{\s*type:\s*'ephemeral'\s*\}/ },
    // and it's actually wired into the request, keyed on the resolved endpoint host
    { name: 'openai-eval builds the system message via buildSystemMessage(systemPrompt, endpointHost)', re: /buildSystemMessage\(systemPrompt,\s*endpointHost\)/ },
  ];
  const missing = checks.filter((c) => !c.re.test(src));
  if (missing.length === 0) pass('openai-eval host-gates the #1709 prompt-cache breakpoint and wires it into the request');
  else fail(`openai-eval prompt-cache wiring missing: ${missing.map((m) => m.name).join('; ')}`);
} catch (e) {
  fail(`openai-eval prompt-cache source test crashed: ${e.message}`);
}

// ── 44d. gemini-eval — static prefix as systemInstruction (#1709) ────
// Gemini has no cache_control field; its implicit prefix caching keys on a
// stable systemInstruction, so the static context must sit there — not inline in
// contents. Source-level, since gemini-eval runs on import.
console.log('\n44d. gemini-eval — static prefix as systemInstruction (#1709)');
try {
  const src = readFileSync(join(ROOT, 'src/cli/eval/gemini.ts'), 'utf-8');
  const usesSystemInstruction = /getGenerativeModel\(\{[\s\S]*?systemInstruction:\s*systemPrompt/.test(src);
  // the per-request call must NOT re-embed the full systemPrompt inline (that
  // would defeat stable-prefix caching and duplicate the context)
  const noInlinePrefix = !/generateContent\(\[[\s\S]*?\{\s*text:\s*systemPrompt\s*\}/.test(src);
  const carriesJdTurn = /generateContent\(`JOB DESCRIPTION TO EVALUATE/.test(src);
  if (usesSystemInstruction && noInlinePrefix && carriesJdTurn) {
    pass('gemini-eval moves the static prefix to systemInstruction and sends only the JD turn (#1709)');
  } else {
    fail(`gemini-eval systemInstruction wiring: sys=${usesSystemInstruction} noInline=${noInlinePrefix} jd=${carriesJdTurn}`);
  }
} catch (e) {
  fail(`gemini-eval systemInstruction source test crashed: ${e.message}`);
}

// ── 44f. openai-tailor — host-gated prompt-cache breakpoint (#1709, #2432) ──
// openai-tailor.ts runs on import (arg parse + fetch), so it can't be imported
// to unit-test the helper — assert the host-gated shape at the source level,
// same approach as 44c for its sibling openai-eval.ts.
console.log('\n44f. openai-tailor — host-gated prompt-cache breakpoint (#1709, #2432)');
try {
  const src = readFileSync(join(ROOT, 'src/cli/eval/openai-tailor.ts'), 'utf-8');
  const checks = [
    // api.openai.com gets a plain-string system message (auto-caches; may reject the field)
    { name: 'openai-tailor gates cache_control off for api.openai.com', re: /host === 'api\.openai\.com'\)\s*return\s*\{\s*role:\s*'system',\s*content:\s*prompt\s*\}/ },
    // other OpenAI-compatible hosts get the ephemeral cache_control breakpoint, text preserved
    { name: 'openai-tailor sends an ephemeral cache_control breakpoint to compatible gateways', re: /text:\s*prompt,\s*cache_control:\s*\{\s*type:\s*'ephemeral'\s*\}/ },
    // and it's actually wired into the request, keyed on the resolved endpoint host
    { name: 'openai-tailor builds the system message via buildSystemMessage(systemPrompt, endpointHost)', re: /buildSystemMessage\(systemPrompt,\s*endpointHost\)/ },
  ];
  const missing = checks.filter((c) => !c.re.test(src));
  if (missing.length === 0) pass('openai-tailor host-gates the #1709 prompt-cache breakpoint and wires it into the request');
  else fail(`openai-tailor prompt-cache wiring missing: ${missing.map((m) => m.name).join('; ')}`);
} catch (e) {
  fail(`openai-tailor prompt-cache source test crashed: ${e.message}`);
}

// ── 44e. ollama-eval — temperature must live in options ────────
// Ollama's /api/chat reads generation params from `options` only; a top-level
// `temperature` is silently ignored (defaulting to 0.8). Assert it sits in
// options so the eval stays deterministic. Source-level: ollama-eval runs on import.
console.log('\n44e. ollama-eval — temperature in options');
try {
  const src = readFileSync(join(ROOT, 'src/cli/eval/ollama.ts'), 'utf-8');
  const inOptions = /options:\s*\{[^}]*temperature:\s*0\.4[^}]*num_ctx/.test(src);
  // must NOT set a top-level temperature in the request body (silently ignored)
  const noTopLevel = !/\n\s*temperature:\s*0\.4,\s*\n\s*options:/.test(src);
  if (inOptions && noTopLevel) {
    pass('ollama-eval sets temperature inside options (not silently ignored at the top level)');
  } else {
    fail(`ollama-eval temperature placement: inOptions=${inOptions} noTopLevel=${noTopLevel}`);
  }
} catch (e) {
  fail(`ollama-eval temperature test crashed: ${e.message}`);
}
