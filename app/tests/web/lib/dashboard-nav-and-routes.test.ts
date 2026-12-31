// The menu: one entry per area, the merged screens as tabs, and every old URL still answering.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

const root = join(import.meta.dirname, "..", "..", "..", "web");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const page = (href: string) => join(root, "src/app", href, "page.tsx");

const MENU = {
  Today: ["/today", "/today/systems"],
  Pipeline: ["/pipeline", "/pipeline/followups"],
  Explore: ["/explore", "/explore/portals"],
  Queue: [],
  Analytics: [],
  Observability: ["/observability", "/observability/health", "/observability/setup", "/observability/onboarding"],
  Logs: [],
  CV: [],
  Browser: [],
  Config: [],
};
const MOVED = {
  "/dashboard": "/today/systems",
  "/followups": "/pipeline/followups",
  "/portals": "/explore/portals",
  "/health": "/observability/health",
  "/onboarding": "/observability/setup",
};

test("the menu has one entry per area and the merged screens are its tabs", async () => {
  const { NAV_ITEMS, tabHref, sectionTabs } = await import("../../../web/src/lib/nav-items.ts");
  assert.deepEqual(Object.fromEntries(NAV_ITEMS.map((i) => [i.label, (i.tabs ?? []).map((t) => tabHref(i, t))])), MENU);
  for (const href of [...NAV_ITEMS.map((i) => i.href), ...Object.values(MENU).flat()]) assert.ok(existsSync(page(href)), `${href} has a page`);
  assert.equal(sectionTabs("/observability/health")?.label, "Observability");
  assert.equal(sectionTabs("/pipeline/42"), undefined, "a detail page shows no section tabs");
});

test("every old URL redirects to the screen that now has its content", async () => {
  const { default: config } = await import("../../../web/next.config.mts");
  const redirects = await config.redirects!();
  assert.deepEqual(Object.fromEntries(redirects.map((r) => [r.source, r.destination])), MOVED);
  assert.ok(redirects.every((r) => "permanent" in r && r.permanent === false));
  for (const [from, to] of Object.entries(MOVED)) {
    assert.ok(!existsSync(page(from)), `${from} has no page of its own left`);
    assert.ok(existsSync(page(to)), `${to} exists`);
  }
});

test("the root page opens Today and no screen brings back the removed Usage panel", () => {
  assert.match(read("src/app/page.tsx"), /redirect\("\/today"\)/);
  assert.match(read("src/app/today/page.tsx"), /TodayDashboard/);
  for (const rel of ["src/app/page.tsx", "src/app/today/systems/page.tsx", "src/components/dashboard/dashboard-page.tsx"]) {
    assert.doesNotMatch(read(rel), /\/api\/usage/);
  }
});
