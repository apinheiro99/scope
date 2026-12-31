// Run: node --test tests/web/ui-architecture/hero-compliance.test.ts
//
// UI architecture guardrail (Taiga Issue #404, inverted by Story #858 / Task #859 to resolve Issue #855): the page-level <Hero> is no longer
// the canonical top of a primary route. AppShell mounts the one ScopeTopbar for every NAV_ITEMS route, so NO primary route's import graph
// may render the shared scope-ui <Hero> (with or without `tone`). Routes keep a body-level <PageHeader> for title/status content.
// Static TypeScript-AST analysis only. Issue #855 is resolved by this migration, not by adding a Hero to /onboarding.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { NAV_ITEMS } from "../../../web/src/lib/nav-items.ts";
import { HERO_FILE, WEB_ROOT, competingHeroes } from "../../support/legacy-hero.ts";
import { adoptedDescendants, adoptedRoots, loadSources } from "../../support/chrome-ownership.ts";

const src = loadSources();
const routes = [...NAV_ITEMS.map((i) => i.href), ...adoptedDescendants(src, adoptedRoots(src))];

test("no primary route (or descendant) renders a competing page <Hero>; the shared topbar is the only hero", () => {
  assert.ok(fs.existsSync(HERO_FILE), "shared Hero component moved — update HERO_FILE");
  assert.ok(NAV_ITEMS.length > 0 && routes.length >= NAV_ITEMS.length);
  const rows = routes.map((r) => ({ route: r, heroes: competingHeroes(r) }));
  const w = Math.max(...routes.map((r) => r.length));
  console.log(["", "Competing page-Hero check (final model)", `shared component: ${path.relative(WEB_ROOT, HERO_FILE)}`,
    ...rows.map((r) => `${r.heroes.length ? "FAIL" : "PASS"} ${r.route.padEnd(w)}  ${r.heroes.map((h) => path.relative(WEB_ROOT, h.file)).join(", ") || "no page <Hero>; AppShell owns the hero"}`), ""].join("\n"));
  const bad = rows.filter((r) => r.heroes.length);
  assert.equal(bad.length, 0, `competing <Hero> in: ${bad.map((r) => r.route).join(", ")}`);
});
