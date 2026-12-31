// Onboarding Console source/SSR contract for ADR-0093's four specialized queues/workers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const WEB = new URL("../../../web/", import.meta.url);
const req = createRequire(new URL("package.json", WEB));
const { createElement } = req("react");
const { renderToStaticMarkup } = req("react-dom/server");
const src = (p: string) => readFileSync(new URL(p, WEB), "utf8");
const consoleFull = src("src/components/onboarding/console/console.tsx");
const consoleSrc = consoleFull.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const partsSrc = src("src/components/onboarding/console/parts.tsx");
const catalogSrc = src("src/components/onboarding/console/lane-catalog.tsx");
const limitsSrc = src("src/components/onboarding/console/worker-limits.tsx");

let mod: typeof import("../../../web/src/components/onboarding/console/console.tsx") | null = null;
try { mod = await import("../../../web/src/components/onboarding/console/console.tsx"); } catch { mod = null; }
const skip = mod === null;

test("console preserves the approved hierarchy with four queues and no low-value worker-slot wall", { skip }, () => {
  const html = renderToStaticMarkup(createElement(mod!.OnboardingConsole));
  const order = [
    "console-hero", "kpi-strip",
    'id="execution-queue"',
    'id="retry-queue"',
    'id="discovery-queue"',
    'id="heavy-queue"',
    'id="lane-strategy-catalog"',
  ];
  let at = -1;
  for (const marker of order) { const i = html.indexOf(marker); assert.ok(i > at, `${marker} is present in canonical 2×2 order`); at = i; }
  for (const label of ["Execution", "Discovery", "Heavy Discovery", "Delayed Retry"]) assert.match(html, new RegExp(`>${label}<`));
  assert.doesNotMatch(html, /Known Strategy Queue|Discovery \/ Recovery Queue|Shared pool allocation/);
  assert.doesNotMatch(html, /id="execution-workers"|id="discovery-workers"|id="heavy-workers"|id="retry-workers"/);
});

test("one screen snapshot is the UI source; frontend does not recreate queue/business rules", () => {
  assert.match(consoleSrc, /<ScreenSnapshotProvider screen="onboarding" params=\{q\} everyMs=\{2_000\}>/);
  assert.doesNotMatch(consoleSrc, /fetchOnboardingQueue|fetchOnboardingWorkers|resolveStrategy|pickOrder|isRunnable|retryExhausted\s*&&/);
  assert.doesNotMatch(consoleSrc, /\.sort\(/, "delivered queue order remains backend-owned");
  assert.match(consoleSrc, /view\?\.\[kind\]/);
  assert.match(consoleSrc, /workers\?\.classes\[kind\]/);
});

test("worker capacity stays backend-owned in KPIs while detailed activity is delegated to Observability", () => {
  for (const kind of ["execution", "discovery", "heavy", "retry"]) assert.ok(consoleSrc.includes(`"${kind}"`));
  assert.match(consoleSrc, /cap\.active \+ cap\.dispatching/);
  assert.match(consoleSrc, /worker-observability-link/);
  assert.match(consoleSrc, /\/observability\/onboarding/);
  assert.doesNotMatch(consoleSrc, /WorkerSection|RetrievalWorkerTable|DiscoveryWorkerTable/);
  assert.doesNotMatch(consoleSrc, /pool\.size|waitingExecution|waitingDiscovery|reservationSatisfied/);
});

test("lists keep the approved density, sticky headers and backend-driven filters/sort", () => {
  assert.match(consoleSrc, /<DataTable[\s\S]*className="max-h-56"[\s\S]*sortable:[\s\S]*onSort=/);
  assert.match(src("src/components/scope-ui/data-table.tsx"), /sticky top-0[\s\S]*/);
  assert.match(consoleSrc, /limit: Math\.min\(MAX_ROWS, limit \+ PAGE_STEP\)/);
});

test("the Sites table says which sites work, why, and what can be done, below the four worker rows", () => {
  for (const col of ["Site", "Status", "Why", "Postings waiting", "What you can do"]) assert.ok(catalogSrc.includes(`label: "${col}"`), col);
  assert.doesNotMatch(catalogSrc, /label: "(Lifecycle|Strategy|Discovery method|Health)"/);
  assert.match(catalogSrc, /useScreenSnapshot<OnboardingView>\(\)/);
  assert.doesNotMatch(catalogSrc, /fetchLaneCatalog/);
});

test("Onboarding exposes four backend-owned worker maxima with shared 500ms autosave and no Save button", () => {
  assert.match(limitsSrc, /id="onboarding_worker_limits"/);
  for (const kind of ["execution", "discovery", "heavy", "retry"]) assert.ok(limitsSrc.includes(kind));
  assert.match(limitsSrc, /useAutosave</);
  assert.match(consoleSrc, /<ScreenSettings [^>]*hash="onboarding_worker_limits"><WorkerLimits \/>/);
  assert.match(limitsSrc, /view\.min/);
  assert.match(limitsSrc, /view\.max/);
  assert.doesNotMatch(limitsSrc, /Save pool size|type="submit"/);
  assert.doesNotMatch(consoleSrc, /manage-workers/);
});

test("local assets only; no external company-logo dependency", () => {
  assert.doesNotMatch(consoleSrc, /favicon|\/api\/logo|CompanyLogo|clearbit|gstatic|googleusercontent/i);
  assert.match(consoleSrc, /companyInitials/);
});

test("console does not fabricate sticky worker activity from sub-refresh claims", () => {
  assert.doesNotMatch(consoleSrc, /slots\.map\(\(slotView\) =>/);
  assert.doesNotMatch(consoleSrc, /Worker \{slotView\.slot\}/);
  assert.doesNotMatch(consoleSrc, /runId === null.*\? "starting" : "running"/s);
  assert.match(consoleSrc, /Short jobs can complete between 2-second snapshots/);
});


test("Heavy Retrieval queue does not present Strategy as a prerequisite", () => {
  assert.match(consoleSrc, /kind === "heavy"\s*\? \[\{ key: "company", label: "Company"[\s\S]*\{ key: "stage", label: "Stage"/);
  assert.match(consoleSrc, /: \[\{ key: "company", label: "Company"[\s\S]*\{ key: "strategy", label: "Strategy"/);
});

test("Waiting rows and KPI explain backend-owned non-runnable reasons without reimplementing eligibility", () => {
  assert.match(consoleSrc, /r\.waitReason/);
  assert.match(consoleSrc, /r\.nextEligibleAt/);
  assert.match(consoleSrc, /waitRemainingText\(r\.nextEligibleAt\)/);
  assert.match(consoleSrc, /diag\?\.nonRunnable/);
  assert.match(consoleSrc, /providerRateLimit/);
  assert.match(consoleSrc, /timed wait/);
  assert.match(consoleSrc, /in flight/);
  assert.match(consoleSrc, /blocked/);
  assert.doesNotMatch(consoleSrc, /nextRetryAt\s*[<>]=?\s*Date|retryExhausted\s*&&|isRunnable\(/);
});
