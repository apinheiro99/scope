import { pass, fail, rmSync, ROOT } from './helpers.mjs';
import { processPipelineBatch, processOffer, PATHS } from '../src/cli/eval/batch-gemini.ts';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

console.log('\nbatch-evaluate.test.mjs — processPipelineBatch and processOffer artifacts');

async function testProcessOffer() {
  const work = mkdtempSync(join(tmpdir(), 'scope-batcheval-'));
  const oldReports = PATHS.reports;
  const oldAdditions = PATHS.trackerAdditions;
  let priorEnv: { scope?: string; tracker?: string } = {};

  try {
    const reportsDir = join(work, 'reports');
    const additionsDir = join(work, 'tracker-additions');
    
    PATHS.reports = reportsDir;
    PATHS.trackerAdditions = additionsDir;
    
    // reserve-report-num.mjs respects these env vars
    process.env.SCOPE_REPORTS_DIR = reportsDir;
    process.env.SCOPE_TRACKER = join(work, 'applications.md');
    // reserve-report-num.mjs (child process) persists reservations in PostgreSQL; without
    // this it falls through to the real app/PostgreSQL test database (REP-0020).
    priorEnv = { scope: process.env.SCOPE_DB, tracker: process.env.SCOPE_TRACKER_DB }; // runner baseline, restored exactly below
    process.env.SCOPE_DB = join(work, 'scope-test');
    process.env.SCOPE_TRACKER_DB = join(work, 'scope-test');

    // Create a dummy applications.md to satisfy reserve-report-num.mjs
    mkdirSync(work, { recursive: true });
    import('fs').then(fs => fs.writeFileSync(join(work, 'applications.md'), '# Applications Tracker\n\n| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n|---|------|---------|------|-------|--------|-----|--------|-------|\n'));

    const mockBrowser = {
      newPage: async () => ({
        url: () => 'https://example.com/job',
        route: async () => {},
        goto: async () => {},
        waitForTimeout: async () => {},
        evaluate: async () => 'Valid JD Text of sufficient length (more than 100 characters). '.repeat(5),
        close: async () => {}
      })
    };

    const mockEvaluate = async () => `
---SCORE_SUMMARY---
COMPANY: Acme Corp
ROLE: Senior Engineer
SCORE: 4.5
ARCHETYPE: Tech Lead
LEGITIMACY: High Confidence
---END_SUMMARY---
`;

    const entry = { url: 'https://example.com/job', company: 'Acme Corp', title: 'Senior Engineer' };
    const result = await processOffer(mockBrowser, entry, 1, mockEvaluate);

    if (result.processed === true) {
      pass('processOffer returns processed: true for an evaluated posting');
    } else {
      fail(`processOffer returned unexpected result: ${JSON.stringify(result)}`);
    }

    const reports = readdirSync(reportsDir).filter(f => !f.includes('-RESERVED.md'));
    if (reports.length === 1 && reports[0].includes('acme-corp') && reports[0].endsWith('.md')) {
      pass(`processOffer writes a markdown report: ${reports[0]}`);
      const content = readFileSync(join(reportsDir, reports[0]), 'utf-8');
      if (content.includes('**Score:** 4.5')) {
        pass('report contains the correct score');
      } else {
        fail('report missing the score');
      }
    } else {
      fail(`processOffer report write failed: ${reports}`);
    }

    const additions = readdirSync(additionsDir);
    if (additions.length === 1 && additions[0].includes('acme-corp') && additions[0].endsWith('.tsv')) {
      pass(`processOffer emits a TSV row for the tracker: ${additions[0]}`);
      const tsv = readFileSync(join(additionsDir, additions[0]), 'utf-8');
      if (tsv.includes('Acme Corp\tSenior Engineer\tEvaluated\t4.5/5')) {
        pass('TSV row contains the correct evaluation data');
      } else {
        fail(`TSV row has wrong content: ${tsv}`);
      }
    } else {
      fail(`processOffer tracker TSV write failed: ${additions}`);
    }

  } finally {
    PATHS.reports = oldReports;
    PATHS.trackerAdditions = oldAdditions;
    delete process.env.SCOPE_REPORTS_DIR;
    delete process.env.SCOPE_TRACKER;
    for (const [name, v] of [['SCOPE_DB', priorEnv.scope], ['SCOPE_TRACKER_DB', priorEnv.tracker]] as const) {
      if (v === undefined) delete process.env[name]; else process.env[name] = v;
    }
    rmSync(work, { recursive: true, force: true });
  }
}

async function testProcessPipelineBatch() {
  const pendingIndices = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const concurrency = 4;
  let activeCount = 0;
  let maxActiveCount = 0;
  let processedCount = 0;

  const mockProcessorFn = async (lineIdx: number, _runIdx: number) => {
    activeCount++;
    if (activeCount > maxActiveCount) {
      maxActiveCount = activeCount;
    }
    
    // Delay to trigger concurrency overlap
    await new Promise(resolve => setTimeout(resolve, 20));
    
    processedCount++;
    activeCount--;
    return { processed: true };
  };

  await processPipelineBatch(pendingIndices, concurrency, mockProcessorFn);

  if (processedCount === 10) {
    pass('processPipelineBatch processes all items');
  } else {
    fail(`processPipelineBatch processed ${processedCount} instead of 10 items`);
  }

  if (maxActiveCount <= concurrency) {
    pass(`concurrency upper bound respected (max ${maxActiveCount} <= limit ${concurrency})`);
  } else {
    fail(`concurrency upper bound violated (max ${maxActiveCount} > limit ${concurrency})`);
  }

  if (maxActiveCount > 1) {
    pass(`concurrency lower bound respected (max ${maxActiveCount} > 1, did not serialize)`);
  } else {
    fail(`concurrency lower bound violated (max ${maxActiveCount} <= 1, execution serialized)`);
  }
}

async function run() {
  try {
    await testProcessPipelineBatch();
    await testProcessOffer();
  } catch (err: any) {
    fail(`batch-evaluate tests crashed: ${err.message}`);
  }
}

// Awaited at top level: discovered suites run in-process, so an un-awaited run()
// executes after import() resolves, overlapping later suites and leaking
// SCOPE_TRACKER / SCOPE_REPORTS_DIR into them.
await run();
