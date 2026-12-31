import { defineConfig } from 'playwright/test';

// The Onboarding browser suite needs a running web app. Unless the operator points SCOPE_WEB_URL at one explicitly, the run owns a
// hermetic stack (temp DB + API + Next dev, tests/support/web-stack.ts) so the suite executes instead of skipping (Task #905).
// The marker survives into the workers, which load this file again with SCOPE_WEB_URL already set.
const EXTERNAL = Boolean(process.env.SCOPE_WEB_URL) && process.env.SCOPE_VISUAL_HERMETIC !== '1';
const WEB_PORT = process.env.SCOPE_VISUAL_WEB_PORT ?? '3101';
if (!EXTERNAL) { process.env.SCOPE_WEB_URL = `http://127.0.0.1:${WEB_PORT}`; process.env.SCOPE_VISUAL_HERMETIC = '1'; }

export default defineConfig({
  testDir: './',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  outputDir: '../../test-results/cv-visual-results',
  snapshotPathTemplate: '{testDir}/__screenshots__/{arg}{ext}',
  ...(EXTERNAL ? {} : {
    webServer: {
      command: 'node tests/support/web-stack.ts visual',
      cwd: '../..',
      url: `http://127.0.0.1:${WEB_PORT}/onboarding`,
      reuseExistingServer: false,
      timeout: 600_000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },
    },
  }),
  use: {
    browserName: 'chromium',
    viewport: { width: 1050, height: 1485 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
  },
});
