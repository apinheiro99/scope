// Story #880 / Task #881: every operational screen renders ONE backend snapshot. Source contracts that fail on the old shape
// (several periodic component subscribers, several operational endpoints joined in the browser, web-side health derivation,
// browser wall clock as "last checked").
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dirname, "..", "..", "..", "web", "src");
const API = join(import.meta.dirname, "..", "..", "..", "src");
const read = (p: string) => readFileSync(p, "utf8");
const files = (dir: string, re: RegExp): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p, re) : re.test(n) ? [p] : []; });
const components = files(join(WEB, "components"), /\.tsx?$/);
const rel = (f: string) => f.slice(WEB.length + 1);

// Only the root AutoRefresh (pages that are not snapshot screens), the snapshot provider and the AI queue provider may subscribe to the site clock.
const SUBSCRIBERS = ["components/auto-refresh.tsx", "components/jobs/job-store.tsx", "components/screen/screen-snapshot.tsx"];

test("the only periodic subscribers are the two root providers and the root AutoRefresh (no per-component polling)", () => {
  const subscribers = components.filter((f) => /\bsubscribeLive\s*\(/.test(read(f))).map(rel).sort();
  assert.deepEqual(subscribers, SUBSCRIBERS);
});

const OPERATIONAL_FETCHES = ["fetchSchedulers", "fetchRankRuns", "fetchSources", "fetchHealth", "fetchMeta", "fetchPipelineComponents", "fetchOnboardingQueue", "fetchOnboardingWorkers",
  "fetchOnboardingPool", "fetchLaneCatalog", "fetchRuntimeControl", "fetchMaintenance", "fetchBackupCatalog", "fetchRetrievalSummary", "fetchRetrievalItems"];

test("no component joins operational endpoints in the browser: screens read the snapshot only", () => {
  const offenders = components.flatMap((f) => OPERATIONAL_FETCHES.filter((fn) => new RegExp(`\\b${fn}\\s*\\(`).test(read(f))).map((fn) => `${rel(f)}: ${fn}`));
  assert.deepEqual(offenders, []);
});

test("health, status, KPI and next-action derivation lives in the backend, not in components", () => {
  const offenders = components.filter((f) => /\b(buildHealthIssues|buildMonitoredSystems|systemsOverview|computeNextAction|worstHealthIssue|badgeCount|schedulerPillStatus)\s*\(/.test(read(f))).map(rel);
  assert.deepEqual(offenders, []);
  const backend = read(join(API, "observability-api", "screens", "index.ts"));
  for (const fn of ["buildHealthIssues", "buildMonitoredSystems", "systemsOverview", "computeNextAction"]) assert.match(backend, new RegExp(`\\b${fn}\\(`), `the snapshot builder calls ${fn}`);
});

// [component that mounts the provider, snapshot it asks for, route it is mounted on]
const SNAPSHOT_SCREENS: [string, string, string][] = [
  ["components/dashboard/dashboard-page.tsx", "dashboard", "/today/systems"], ["components/health/health-page.tsx", "health", "/observability/health"],
  ["components/onboarding/console/console.tsx", "onboarding", "/observability/setup"],
  ["components/observability/observability-view.tsx", "observability", "/observability"],
  ["components/pipeline-view.tsx", "pipeline", "/pipeline"], ["components/config-form.tsx", "config", "/config"],
  ["components/logs/logs-view.tsx", "logs", "/logs"],
];

test("each migrated screen mounts exactly one snapshot provider", () => {
  for (const [file, screen] of SNAPSHOT_SCREENS) {
    const src = read(join(WEB, file));
    assert.equal([...src.matchAll(/<ScreenSnapshotProvider\b/g)].length, 1, `${file} has one provider`);
    assert.match(src, new RegExp(`screen="${screen}"`), `${file} asks for the ${screen} snapshot`);
  }
});

test("a snapshot screen is not also re-rendered by the root AutoRefresh", () => {
  const auto = read(join(WEB, "components", "auto-refresh.tsx"));
  assert.match(auto, /ownsSnapshot\(pathname\)/);
  const routes = read(join(WEB, "lib", "screen-routes.ts"));
  // Every route that mounts a snapshot provider (Pipeline included) must be excluded from the root router.refresh().
  for (const [file, , route] of SNAPSHOT_SCREENS) assert.ok(routes.includes(`"${route}"`), `${route} (${file}) is snapshot-owned, so the root AutoRefresh must skip it`);
});

test("freshness is relative and monotonic: no browser wall clock decides what is shown as checked/updated", () => {
  const health = read(join(WEB, "components", "health", "health-page.tsx"));
  assert.doesNotMatch(health, /Last checked|new Date\(\)/, "Health no longer stamps the browser clock as 'Last checked'");
  const dash = read(join(WEB, "components", "dashboard", "dashboard-page.tsx"));
  assert.doesNotMatch(dash, /Last updated/);
  const provider = read(join(WEB, "components", "screen", "screen-snapshot.tsx"));
  assert.match(provider, /performance\.now\(\)/);
  assert.doesNotMatch(provider, /Date\.now\(\)|new Date\(/);
  const ctl = read(join(WEB, "lib", "screen-snapshot.ts"));
  assert.doesNotMatch(ctl, /Date\.now\(\)|new Date\(/);
});

test("the backend snapshot cadence equals the site refresh cadence", () => {
  const web = Number(/LIVE_REFRESH_MS\s*=\s*([\d_]+)/.exec(read(join(WEB, "lib", "live-refresh.ts")))![1].replace(/_/g, ""));
  const api = Number(/SNAPSHOT_CADENCE_MS\s*=\s*([\d_]+)/.exec(read(join(API, "observability-api", "screen-snapshot.ts")))![1].replace(/_/g, ""));
  assert.equal(api, web);
});

test("Pipeline has ONE canonical data generation: the page seeds the snapshot, it does not read the inbox/tracker itself", () => {
  const page = read(join(WEB, "app", "pipeline", "page.tsx"));
  assert.doesNotMatch(page, /pipelineSummary|loadInbox|loadApplications/, "no legacy page-level inbox/tracker read");
  assert.match(page, /seedScreenSnapshot<[^>]+>\(\s*"pipeline"/);
  const view = read(join(WEB, "components", "pipeline-view.tsx"));
  assert.match(view, /initial=\{initial\}/, "the provider receives the seeded snapshot");
  assert.doesNotMatch(view, /ssrInbox|ssrApplications/);
  const provider = read(join(WEB, "components", "screen", "screen-snapshot.tsx"));
  assert.match(provider, /seeded\.current/, "a seeded provider does not re-read at mount");
});
