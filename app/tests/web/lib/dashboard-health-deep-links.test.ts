// Run: node --test tests/lib/dashboard-health-deep-links.test.mjs
//
// Regression baseline for Task #378 (Dashboard -> Health deep-link,
// Milestone 50) and the coupling it created: hero-system-cards.tsx builds
// its link from `system.anchor` (dynamic, safe by construction), but
// automation-freshness-card.tsx hardcodes five literal `/health?issue=<id>`
// hrefs (Milestone 49) that must stay in lockstep with the anchors
// buildMonitoredSystems() actually produces — nothing enforces that pairing
// at compile time, so a renamed/added/removed system silently produces a
// dead deep-link with no test failure until this file existed.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMonitoredSystems } from "../../../src/lib/operational/health-issues.ts";
import { MONITORED_SYSTEM_DEFS } from "../../../src/lib/operational/monitored-systems.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../web");
const read = (rel) => readFileSync(join(root, rel), "utf8");

function schedulersResult(entries) {
  return { state: "ok", data: { schedulers: entries } };
}

test("hero-system-cards.tsx links each card via the system's own anchor, not a hardcoded path", () => {
  const src = read("src/components/dashboard/hero-system-cards.tsx");
  assert.match(src, /href=\{`\/observability\/health\?issue=\$\{system\.anchor\}`\}/);
});

test("buildMonitoredSystems() produces exactly the anchor set automation-freshness-card.tsx hardcodes", () => {
  const systems = buildMonitoredSystems(schedulersResult([]), null);
  const anchors = new Set(systems.map((s) => s.anchor));
  const expected = new Set(["email-intake", "discovery", "rank", "scan", "database"]);
  assert.deepEqual(anchors, expected, "a system was added/renamed/removed without updating automation-freshness-card.tsx's hardcoded links");
});

test("the anchors buildMonitoredSystems() produces are exactly the registry ids", () => {
  const systems = buildMonitoredSystems(schedulersResult([]), null);
  assert.deepEqual(systems.map((s) => s.anchor), MONITORED_SYSTEM_DEFS.map((d) => d.id));
  assert.deepEqual(systems.map((s) => s.name), MONITORED_SYSTEM_DEFS.map((d) => d.label));
});

// One object everywhere: Config, Health and Dashboard must not keep their own
// name lists or status maps for the monitored systems.
test("Health and Dashboard render the backend snapshot's monitored systems (Story #880), with no local derivation and no local name list", () => {
  const health = read("src/components/health/health-page.tsx");
  const dash = read("src/components/dashboard/dashboard-page.tsx");
  for (const [file, src] of [["health", health], ["dashboard", dash]]) {
    assert.match(src, /systems/, `${file} must render the snapshot's monitored systems`);
    assert.doesNotMatch(src, /buildMonitoredSystems|buildHealthIssues|systemsOverview|computeNextAction|worstHealthIssue/, `${file} must not derive health/status/next-action in the web layer`);
    for (const label of ["Email intake", "Discovery scan", "Ranking/evaluation", "Ranking / evaluation", "Scheduler heartbeat", "Database update", "database-freshness"]) {
      assert.ok(!src.includes(`"${label}"`), `${file} hardcodes the label "${label}"`);
    }
  }
  assert.ok(!/buildStatusPills|systemHeadline/.test(dash), "dashboard must not derive its headline from a parallel pill set");
});
