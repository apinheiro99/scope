// Run: node --test tests/web/source-contracts/onboarding-observability-final-ui.test.ts
// Task #736 (Story #719) source contract for the final Observability > Onboarding BODY: tabs, source-backed visuals, N/A honesty,
// companion owners. Chrome stays owned by app-chrome (guarded by shared-chrome / chrome-route-matrix); live API-to-DOM parity is browser evidence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describeMetric } from "../../../web/src/lib/onboarding-observability.ts";

const SRC = join(import.meta.dirname, "..", "..", "..", "web", "src");
const DIR = join(SRC, "components/observability/onboarding");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const files = readdirSync(DIR).filter((f) => /\.(tsx?|css)$/.test(f));
const all = files.map((f) => readFileSync(join(DIR, f), "utf8")).join("\n");
const view = read("components/observability/onboarding-observability-view.tsx");
const sections = read("components/observability/onboarding/sections.tsx");
const chart = read("components/observability/onboarding/trend-chart.tsx");

test("seven internal sections are keyboard-operable WAI-ARIA tabs", () => {
  for (const l of ["Overview", "Capacity", "Demand", "Workers", "Discovery", "Queue Health", "Dispositions"]) assert.ok(sections.includes(`label: "${l}"`), l);
  for (const t of ['role="tablist"', 'role="tab"', "aria-selected", "tabIndex={value === s.id ? 0 : -1}", "ArrowRight", "ArrowLeft", '"Home"', '"End"', 'aria-controls="onb-tabpanel"']) assert.ok(sections.includes(t), t);
  assert.match(view, /role="tabpanel"/);
  assert.match(view, /<OnboardingTabs value=\{section\} onChange=\{onSection\} \/>/);
});

test("every section lists what it shows and what is NOT measured; unsupported regions render N/A, never a value", () => {
  assert.equal((sections.match(/^\s+(overview|capacity|demand|workers|discovery|"queue-health"|dispositions): \{ title:/gm) ?? []).length, 7);
  const panel = read("components/observability/onboarding/panel.tsx");
  assert.match(panel, /Not measured/);
  assert.match(panel, /data-kind="not_measured"/);
  assert.match(view, /<NotMeasured /);
  for (const n of ["Active workers", "Queue health percentage", "Eligible Execution demand", "Recovery estimate", "Queue age"]) assert.ok(sections.includes(n), n);
});

test("no storyboard literal leaks into production source: illustrative numbers, dates, classes or targets", () => {
  const forbidden = [/2,331|1,421|2,480|1,823|\b92%|0\.8%|\+12%|\+28%/, /Apr\s+2[0-9]/, /Not Qualified|Referred|Successful/, /target\s*[≥>=]+\s*9\d%/i, /John Doe/];
  for (const re of forbidden) assert.ok(!re.test(all + view), String(re));
});

test("the chart only visualizes canonical buckets: a value-less bucket is a gap bar and is never drawn as zero", () => {
  assert.match(chart, /v\.kind === "unavailable"/);
  assert.match(chart, /className="onb-gap"/);
  assert.match(chart, /className="onb-bar-zero"/);
  assert.match(chart, /data-kind=\{?|"data-kind": v\.kind/);
  assert.ok(!/\?\?\s*0\b|\|\|\s*0\b/.test(chart), "no null->0 coercion");
  assert.ok(!/interpolat|smooth|curve/i.test(chart), "no interpolation of missing buckets");
  // behavioural pin on the same classifier the chart uses
  assert.equal(describeMetric({ value: null, unit: "count", unavailable: "gap" }).kind, "unavailable");
  assert.equal(describeMetric({ value: 0, unit: "count" }).kind, "observed_zero");
  assert.match(chart, /formatEt\(/);
});

test("coverage states keep distinct classes and the band uses real segment spans", () => {
  const css = readFileSync(join(DIR, "onboarding.css"), "utf8");
  for (const s of ["observed", "gap", "not_retained", "no_matching_rows"]) assert.ok(css.includes(`.onb-seg-${s}`), s);
  assert.match(chart, /Date\.parse\(s\.toUtc\) - Date\.parse\(s\.fromUtc\)/);
});

test("lane drill-down uses backend lane rows, a focus action and the backend cursor pager", () => {
  assert.match(view, /data-testid="onb-lane-focus"/);
  assert.match(view, /onLane\(l\.lane\)/);
  assert.match(view, /nextCursor/);
  assert.ok(!/\.slice\(/.test(view));
});

test("Logs stay with Health: a link only, no settings controls or log viewer re-implemented", () => {
  const c = read("components/observability/onboarding/companion.tsx");
  assert.match(c, /href="\/observability\/health"/);
  assert.ok(!/<input|<select|<textarea|<form|onChange|fetch\(/.test(c));
  assert.match(c, /not a metrics source/);
});

test("the body adds no chrome, no primary nav entry and no write: shared chrome owners are untouched", () => {
  assert.ok(!/ScopeTopbar|scope-chrome|rc-circuit|\/brand\/|<Hero\b|<aside\b/.test(all + view));
  assert.doesNotMatch(read("lib/nav-items.ts"), /href: "[^"]*onboarding/, "no primary nav entry for the drill-down");
  assert.ok(!/method:\s*"(POST|PUT|PATCH|DELETE)"|XMLHttpRequest/.test(all + view));
});

test("Observability links to the Onboarding drill-down instead of repeating its metrics", () => {
  const obs = read("components/observability/observability-view.tsx");
  assert.match(obs, /href="\/observability\/onboarding"/);
  assert.doesNotMatch(obs, /OnboardingEntryCard|summaryPath|alertsPath/);
});

test("stable test ids exist for browser evidence", () => {
  for (const id of ["onb-tabs", "onb-tabpanel", "onb-title", "onb-kpi-strip", "onb-chart", "onb-chart-bar", "onb-coverage-band", "onb-not-measured", "onb-events-table", "onb-companions"]) {
    assert.ok((all + view).includes(`"${id}"`) || (all + view).includes(`testId="${id}"`) || (all + view).includes(`data-testid="${id}"`), id);
  }
});

test("Task #860: KPI text and the trend table use the one display formatter; chart scaling still reads the raw metric.value", () => {
  const lib = readFileSync(join(SRC, "lib/onboarding-observability.ts"), "utf8");
  const chart = readFileSync(join(SRC, "components/observability/onboarding/trend-chart.tsx"), "utf8");
  const panel = readFileSync(join(SRC, "components/observability/onboarding/panel.tsx"), "utf8");
  assert.match(lib, /text: formatMetricNumber\(m\.value\)/);
  assert.ok(!/String\(m\.value\)/.test(lib), "raw String(m.value) must not reach display text");
  assert.equal((lib.match(/export function formatMetricNumber/g) ?? []).length, 1, "one formatter owner");
  assert.ok(/\(b\.metric\.value as number\) \/ max/.test(chart) && /typeof b\.metric\.value === "number"/.test(chart), "bar height scales from metric.value");
  assert.ok(!/parseFloat|Number\(\s*v\.text|Number\(\s*view\.text/.test(chart + panel), "formatted text is never parsed back into a number");
});
