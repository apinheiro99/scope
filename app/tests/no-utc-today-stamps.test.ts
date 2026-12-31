// tests/no-utc-today-stamps.test.ts — Taiga SCOPE Story #362 guard: files that were fixed to stamp "today" with the
// operational day (the server/container process clock) must not go back to the UTC day. `new Date().toISOString().slice(0, 10)` /
// `.split('T')[0]` is the UTC day: it flips to tomorrow at 8 PM ET. Date ARITHMETIC on a given date-only string stays UTC
// on purpose (the project convention: calendar arithmetic on a date-only string is pure UTC number-line math) and is not matched here (only a bare `new Date()` receiver is).
import { readFileSync } from 'node:fs';
import { pass, fail } from './helpers.mjs';

const FIXED = [
  'src/postings/archive.ts', 'src/cli/eval/openrouter.ts', 'src/cli/eval/batch-gemini.ts', 'src/cli/scan/interamt.ts', 'src/scan/legacy-scan.ts', 'src/cli/scan/full.ts',
  'src/analytics/stats.ts', 'src/tracker/service.ts', 'web/src/app/api/run/route.ts', 'web/src/app/api/health/log/route.ts', 'src/logger.ts',
  'src/cli/eval/openai-tailor.ts', 'src/cli/eval/gemini.ts', 'src/cli/eval/ollama.ts', 'src/cli/eval/openai.ts', 'src/cli/outcome.ts', 'scripts/maintenance/fix-slugs.ts', 'src/analytics/funnel-velocity.ts', 'src/applications/assessment-log.ts',
  'src/applications/answers.ts', 'scripts/validation/check-table-freshness.ts', 'src/companies/funded.ts', 'src/cli/analyze-patterns.ts', 'src/analytics/company-history.ts',
  'src/cv/pdf.ts', 'src/followup/cadence.ts', 'src/followup/seed.ts', 'src/cli/tracker/set-status.ts',
];
const BAD = /new Date\(\)\.toISOString\(\)\.(slice\(0, ?10\)|split\(['"]T['"]\)\[0\])/;

for (const f of FIXED) {
  const hit = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').split('\n').findIndex((l) => BAD.test(l));
  hit < 0 ? pass(`${f}: no UTC "today" stamp`) : fail(`${f}:${hit + 1} stamps "today" with the UTC day; use systemToday()/systemDay()`);
}
