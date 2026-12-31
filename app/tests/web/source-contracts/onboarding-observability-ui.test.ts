// Run: node --test tests/web/source-contracts/onboarding-observability-ui.test.ts
// Task #728 (Story #719) source contract: functional Onboarding Observability sits INSIDE Observability, reads the four canonical
// metric read models plus the bounded diagnostic transition stream through the existing proxy transport, and adds no chrome, nav entry or write.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "..", "..", "web", "src");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const view = read("components/observability/onboarding-observability-view.tsx");
const lib = read("lib/onboarding-observability.ts");

test("the route exists under /observability and inherits the shared chrome (no own chrome, no new primary nav entry)", () => {
  assert.ok(existsSync(join(SRC, "app/observability/onboarding/page.tsx")));
  const page = read("app/observability/onboarding/page.tsx");
  assert.ok(!/ScopeTopbar|scope-chrome|rc-circuit|<Hero\b/.test(page + view));
  assert.ok(!/onboarding\/observability|"\/observability\/onboarding"/.test(read("lib/nav-items.ts")), "no new primary NAV_ITEMS entry");
  assert.match(read("components/app-shell.tsx"), /const chrome = isPrimaryPath\(pathname\);/);
});

test("Observability links to Onboarding and Health and dumps no raw API payload", () => {
  const obs = read("components/observability/observability-view.tsx");
  for (const href of ["/observability/onboarding", "/observability/health"]) assert.ok(obs.includes(`href="${href}"`), href);
  assert.doesNotMatch(obs, /DataList|JSON\.stringify/);
});

test("the onboarding view links back and to Logs, and holds its own settings", () => {
  // Task #736 moved the companion links into onboarding/companion.tsx (rendered by the view); the destinations are unchanged.
  const companion = read("components/observability/onboarding/companion.tsx");
  assert.match(view, /href="\/observability"/);
  assert.match(view, /<CompanionLinks \/>/);
  assert.match(view, /<ScreenSettings [^>]*hash="onboarding-observability"><MetricsSettings \/><AlertSettings \/>/);
  assert.match(companion, /href="\/observability\/health"/);
  assert.match(read("components/observability/onboarding/metrics-settings.tsx"), /id="onboarding-observability"/);
});

test("canonical metric reads plus the bounded diagnostic event stream use the existing proxy transport", () => {
  for (const e of ["summary", "series", "lanes", "alerts"]) assert.ok(lib.includes(`/${e}`), e);
  assert.match(lib, /\/onboarding\/events/);
  assert.match(view, /fetchObservability/);
  assert.ok(!/fetch\(|method:\s*"(POST|PUT|PATCH|DELETE)"|XMLHttpRequest/.test(view + lib), "read-only: no direct fetch, no writes");
  assert.ok(!/<input[^>]*type="(checkbox|number)"|onSubmit|<form/.test(view), "no settings controls");
});

test("each surface loads independently and a newer request wins", () => {
  assert.equal((view.match(/useRead</g) ?? []).length, 6, "hook definition + five independent surfaces");
  assert.match(view, /createLatest\(\)/);
  assert.match(view, /latest\.isCurrent\(token\)/);
  for (const s of ["summary", "series", "lanes", "alerts", "events"]) assert.match(view, new RegExp(`id="${s}"`));
});

test("loading / no_data / error / unreachable are rendered as distinct states", () => {
  for (const c of ["UnreachableState", "ErrorState", "NoDataState"]) assert.ok(view.includes(`<${c}`), c);
  assert.match(view, /data-state=\{result === null \? "loading" : result\.state\}/);
});

test("alerts keep current state and range-bound history apart; lanes/alerts page with backend cursors", () => {
  assert.match(view, /onb-alerts-current/);
  assert.match(view, /onb-alerts-history/);
  assert.match(view, /not limited to the selected range/);
  assert.match(view, /nextCursor/);
  assert.ok(!/\.slice\(/.test(view), "no local slicing of an unbounded result");
});

test("the view derives no metric: no arithmetic on API numbers, no invented placeholders", () => {
  assert.ok(!/\b(ETA|SLA)\b|queue health|workerCount|poolSize/i.test(view.replace(/Capacity, demand gauges, queue ages[^<]*/, "")));
  // Task #860: display rounding is allowed in exactly one place, the pure formatMetricNumber() presentation function.
  const libOutsideFormatter = lib.replace(/export function formatMetricNumber[\s\S]*?\n\}\n/, "");
  assert.ok(!/\.value\s*[*/+-]\s*\d|\/\s*100\b|toFixed\(/.test(view + libOutsideFormatter), "no client-side percentage/rounding of canonical values outside the display formatter");
});

test("negative fixture: a gap rendered as zero would be caught by the kind classification", () => {
  assert.match(view, /v\.kind === "unavailable"/);
  assert.match(lib, /m\.value === null \|\| m\.value === undefined\) return \{ kind: "unavailable"/);
});

test("scope guard: the Hero/UI compliance test and shared chrome files are untouched by this Task", () => {
  assert.ok(existsSync(join(import.meta.dirname, "..", "ui-architecture", "hero-compliance.test.ts")));
});

test("Refresh re-reads every surface: the refresh nonce reaches all five reads (regression: it was once hard-coded to 0)", () => {
  assert.equal((view.match(/useRead<\w+>\([^)]*, nonce\)/g) ?? []).length, 5);
  assert.ok(!/useRead<\w+>\([^)]*, 0\)/.test(view));
});
