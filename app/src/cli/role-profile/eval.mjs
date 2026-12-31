#!/usr/bin/env node
/**
 * role-profile-eval.mjs — deterministic, offline, N-profile job fit CLI.
 *
 * Thin CLI wrapper around lib/role-profile-fit.mjs. Reads config/profile.yml's
 * `role_profiles` list (any length — this script never assumes 2) and scores
 * a job description against every profile independently, printing per-profile
 * scores plus the consolidated best-fit / good-fits / no-fit verdict.
 *
 * This is NOT a replacement for the holistic A-F LLM evaluation in
 * modes/oferta.md ("no arithmetic formula" per modes/_shared.md) — it is a
 * fast, explainable, zero-cost cross-check used for regression testing and
 * for validating the role_profiles keyword/weight config against real job
 * text before trusting it in the live pipeline.
 *
 * Usage:
 *   node src/cli/role-profile/eval.mjs --file reports/004-databricks-2026-08-02.md
 *   node src/cli/role-profile/eval.mjs "<job text>"
 *   node src/cli/role-profile/eval.mjs --file jd.txt --json
 */

import { readFileSync, existsSync } from 'fs';
import { load as yamlLoad } from 'js-yaml';
import {
  loadBaselineConstraints,
  evaluateJobAgainstProfiles,
} from '../../../lib/role-profile-fit.mjs';
import { openStore, closeStore, toEngineProfiles } from '../../../lib/role-profile-store.mjs';

const PROFILE_PATH = process.env.SCOPE_PROFILE || `${process.env.SCOPE_PRIVATE_DIR ? `${process.env.SCOPE_PRIVATE_DIR}/` : ''}config/profile.yml`;
const CV_PATH = process.env.SCOPE_CV || `${process.env.SCOPE_PRIVATE_DIR ? `${process.env.SCOPE_PRIVATE_DIR}/` : ''}cv.md`;

function parseArgs(argv) {
  const args = { json: false, file: null, text: null };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--file') args.file = argv[++i];
    else rest.push(a);
  }
  if (!args.file && rest.length) args.text = rest.join(' ');
  return args;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    console.log(`
role-profile-eval.mjs — deterministic N-profile job fit check

  node src/cli/role-profile/eval.mjs "<job text>"
  node src/cli/role-profile/eval.mjs --file <path>
  node src/cli/role-profile/eval.mjs --file <path> --json
`);
    process.exit(0);
  }

  const { json, file, text } = parseArgs(argv);
  let jobText = text || '';
  if (file) {
    if (!existsSync(file)) {
      console.error(`Fatal: file not found: ${file}`);
      process.exit(1);
    }
    jobText = readFileSync(file, 'utf-8');
  }
  if (!jobText.trim()) {
    console.error('Fatal: no job text provided (pass text or --file).');
    process.exit(1);
  }

  const doc = existsSync(PROFILE_PATH) ? (yamlLoad(readFileSync(PROFILE_PATH, 'utf-8')) || {}) : {};
  const baseline = loadBaselineConstraints(doc);
  const db = await openStore();
  let profiles;
  try {
    profiles = await toEngineProfiles(db); // active profiles only
  } finally {
    await closeStore(db);
  }

  if (profiles.length === 0) {
    if (json) console.log(JSON.stringify({ configured: false, results: [] }));
    else console.log(`No active profiles in PostgreSQL — nothing to evaluate. Use role-profile-manage.mjs to create one.`);
    process.exit(0);
  }

  // Candidate text feeds hard-requirement gap detection (see
  // lib/role-profile-fit.mjs detectHardRequirementGaps) — optional, fails
  // open to '' (gap detection stays disabled) if cv.md is missing.
  const candidateText = existsSync(CV_PATH) ? readFileSync(CV_PATH, 'utf-8') : '';
  const evaluation = evaluateJobAgainstProfiles(jobText, profiles, baseline, candidateText);

  if (json) {
    console.log(JSON.stringify({ configured: true, ...evaluation }, null, 2));
    return;
  }

  console.log(`\nEvaluated against ${profiles.length} role profile(s):\n`);
  for (const r of [...evaluation.results].sort((a, b) => b.score - a.score)) {
    console.log(`  [${r.classification.padEnd(10)}] ${r.score.toFixed(1)}/5  ${r.name}  (${r.id})  location=${r.locationFit}`);
    if (r.matched.core.length) console.log(`           matched: ${r.matched.core.join(', ')}`);
    if (r.missingCore.length) console.log(`           missing: ${r.missingCore.join(', ')}`);
    if (r.hardGaps.length) console.log(`           hard gaps: ${r.hardGaps.map(g => g.term).join(', ')}`);
  }
  console.log('');
  if (evaluation.noRelevantFit) {
    console.log('Verdict: no relevant fit for any configured profile.');
  } else {
    console.log(`Verdict: best fit -> ${evaluation.bestProfile.name} (${evaluation.bestProfile.id})`);
    const others = evaluation.goodFits.filter(g => g.id !== evaluation.bestProfile.id);
    if (others.length) console.log(`         also a good fit -> ${others.map(o => o.name).join(', ')}`);
  }
}

main().catch(e => {
  console.error(`Fatal: ${e.message}`);
  process.exit(1);
});
