import { defineConfig } from 'playwright/test';

// The browser journeys, over one of two targets. With SCOPE_STAGING_URL they run against the release in staging. Without it they
// start their own stack: the built panel, the real API and a throwaway schema of the test database (tests/support/web-stack.ts),
// holding the data src/staging-seed.ts writes in both cases.
const STAGING = process.env.SCOPE_STAGING_URL;
const url = (port: string) => `http://127.0.0.1:${port}`;
const WEB = url(process.env.SCOPE_E2E_WEB_PORT ?? '3102');
/** An installation nobody set up yet. Only the test-owned stack has one: staging is always seeded. */
export const FRESH_WEB = url(process.env.SCOPE_E2E_FRESH_WEB_PORT ?? '3103');

const stack = (mode: string, web: string) => ({
  command: `node tests/support/web-stack.ts ${mode}`,
  cwd: '../..',
  url: `${web}/today`,
  reuseExistingServer: false,
  timeout: 600_000, // each built stack builds its own panel
  gracefulShutdown: { signal: 'SIGTERM' as const, timeout: 15_000 },
});

export default defineConfig({
  testDir: './',
  testMatch: '**/*.spec.ts',
  testIgnore: STAGING ? '**/first-run.spec.ts' : [],
  workers: 1,
  forbidOnly: true,
  retries: STAGING ? 1 : 0, // the test-owned stack has no network to blame: a failure there is a failure
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  outputDir: '../../test-results/staging',
  webServer: STAGING ? undefined : [stack('e2e', WEB), stack('e2e-fresh', FRESH_WEB)],
  use: { baseURL: STAGING || WEB, trace: 'retain-on-failure', screenshot: 'only-on-failure', locale: 'en-US', timezoneId: 'America/New_York' },
});
