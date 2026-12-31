// Taiga Tasks #672/#678: the Onboarding panel order/structure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

test("Onboarding is queues, workers and the Catalog only; worker capacity is reached from Observability", () => {
  const web = new URL("../../../web/src/components/", import.meta.url);
  const page = readFileSync(new URL("onboarding/onboarding-page.tsx", web), "utf8");
  assert.ok(page.includes("<OnboardingConsole />") && !/RunsCard|RecipesCard|PoolCard|Glossary|onboarding-providers/.test(page), "the page is the console and nothing else");
  assert.ok(!existsSync(new URL("onboarding/runs-card.tsx", web)) && !existsSync(new URL("onboarding/recipes-card.tsx", web)) && !existsSync(new URL("onboarding/pool-card.tsx", web)), "the removed cards no longer exist");
  const obs = readFileSync(new URL("observability/observability-view.tsx", web), "utf8");
  assert.ok(obs.includes('href="/observability/onboarding"'), "Observability links to worker capacity instead of hosting it");
  assert.ok(!readFileSync(new URL("health/health-page.tsx", web), "utf8").includes("LaneThrottleCard") && !existsSync(new URL("onboarding/lane-throttle-card.tsx", web)), "the Lane Throttling card is gone (Task #786)");
});
