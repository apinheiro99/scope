// Run: node --test tests/web/ui-architecture/chrome-route-matrix.test.ts
//
// Task #770 (Story #719): deterministic route-by-route Hero / Menu / Background verdicts for the SHARED app chrome.
// Rows = NAV_ITEMS + adopted descendants (e.g. /observability/onboarding). Adopted routes must PASS ownership; the rest are
// NOT_YET_MIGRATED. The legacy per-page Hero verdict is printed in its own column and never overwritten (hero-compliance.test.ts asserts it).
// Static ownership only: pixel/geometry parity is proven in the browser, not here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NAV_ITEMS } from "../../../web/src/lib/nav-items.ts";
import { adoptedDescendants, adoptedRoots, chromeRow, loadSources, type Sources } from "../../support/chrome-ownership.ts";

const src = loadSources();
const roots = adoptedRoots(src);
const routes = [...NAV_ITEMS.map((i) => i.href), ...adoptedDescendants(src, roots)];
const rows = routes.map((r) => chromeRow(src, roots, r));

// A fixture is the real tree with ONE deliberate violation, judged by the same detector as production.
const mutate = (patch: Sources): Sources => ({ ...src, ...patch });
const ONB = "/observability/onboarding";
const ONB_PAGE = "app/observability/onboarding/page.tsx";

test("adoption is derived from NAV_ITEMS: every primary destination is a root, and descendants are discovered", () => {
  assert.deepEqual(roots, NAV_ITEMS.map((i) => i.href));
  assert.equal(NAV_ITEMS.length, 10);
  const desc = adoptedDescendants(src, roots);
  assert.ok(desc.includes(ONB), "the onboarding observability descendant is covered");
  assert.ok(NAV_ITEMS.every((i) => routes.includes(i.href)) && routes.includes(ONB));
});

test("route matrix — every primary route and descendant is ADOPTED with Hero / Menu / Background PASS", () => {
  const w = Math.max(...routes.map((r) => r.length));
  const lines = [
    "",
    "Shared chrome route matrix (Task #859, final model)",
    `${"Route".padEnd(w)}  ${"Adoption".padEnd(11)} ${"Hero".padEnd(6)} ${"Menu".padEnd(6)} Background`,
    ...rows.map((r) => `${r.route.padEnd(w)}  ${r.adoption.padEnd(11)} ${r.hero.verdict.padEnd(6)} ${r.menu.verdict.padEnd(6)} ${r.background.verdict}`),
    "",
    ...rows.slice(0, 1).flatMap((r) => [`${r.route} (representative)`, `  Hero:       ${r.hero.detail}`, `  Menu:       ${r.menu.detail}`, `  Background: ${r.background.detail}`]),
    "",
  ];
  console.log(lines.join("\n"));
  assert.equal(rows.length, new Set(routes).size, "one row per route");
  for (const r of rows) {
    assert.equal(r.adoption, "ADOPTED", `${r.route} must be covered by the shared chrome`);
    for (const d of ["hero", "menu", "background"] as const) assert.equal(r[d].verdict, "PASS", `${r.route} ${d}: ${r[d].detail}`);
  }
  assert.ok(!JSON.stringify(rows).includes("NOT_YET_MIGRATED") && !JSON.stringify(rows).includes("NOT_APPLICABLE"));
});

test("positive control: the unmutated tree passes all detectors for the onboarding descendant", () => {
  const r = chromeRow(mutate({}), roots, ONB);
  assert.deepEqual([r.hero.verdict, r.menu.verdict, r.background.verdict], ["PASS", "PASS", "PASS"]);
});

test("negative: a route-local <ScopeTopbar>, a route-imported chrome module or a competing <Hero> fails Hero", () => {
  const page = src[ONB_PAGE];
  const topbar = `import { ScopeTopbar } from "@/components/app-chrome/scope-topbar";\n${page}\nexport const X = () => <ScopeTopbar />;`;
  assert.equal(chromeRow(mutate({ [ONB_PAGE]: topbar }), roots, ONB).hero.verdict, "FAIL");
  assert.equal(chromeRow(mutate({ [ONB_PAGE]: page + `\nexport const Y = () => <Hero tone="cyan" />;` }), roots, ONB).hero.verdict, "FAIL");
  const second = mutate({ "components/observability/extra.tsx": `export const Z = () => <ScopeTopbar />;` });
  assert.equal(chromeRow(second, roots, ONB).hero.verdict, "FAIL", "a second mount anywhere breaks the single-owner rule");
});

test("negative: a second NAV_ITEMS definition or a route-local primary menu/sidebar fails Menu", () => {
  const dup = mutate({ "components/observability/nav.tsx": `export const NAV_ITEMS = [{ href: "/a", label: "A" }];` });
  assert.equal(chromeRow(dup, roots, ONB).menu.verdict, "FAIL");
  const arr = `const MENU = [{ href: "/dashboard", label: "D" }, { href: "/pipeline", label: "P" }, { href: "/config", label: "C" }];`;
  assert.equal(chromeRow(mutate({ [ONB_PAGE]: src[ONB_PAGE] + "\n" + arr }), roots, ONB).menu.verdict, "FAIL");
  assert.equal(chromeRow(mutate({ [ONB_PAGE]: src[ONB_PAGE] + "\nexport const S = () => <aside />;" }), roots, ONB).menu.verdict, "FAIL");
  const shell = src["components/app-shell.tsx"].replace(/import \{ NAV_ITEMS, isActiveItem, isPrimaryPath \} from "@\/lib\/nav-items";/, "");
  assert.equal(chromeRow(mutate({ "components/app-shell.tsx": shell }), roots, ONB).menu.verdict, "FAIL", "AppShell must consume NAV_ITEMS");
});

test("negative: route-local background/branding asset or a divergent chrome background fails Background", () => {
  for (const bad of [`const a = "/brand/rc-circuit.svg";`, `const a = "/brand/scope-wordmark-approved.png";`, `import "@/components/app-chrome/scope-chrome.css";`, `const s = { backgroundImage: 'url("/img/x.svg")' };`]) {
    assert.equal(chromeRow(mutate({ [ONB_PAGE]: src[ONB_PAGE] + "\n" + bad }), roots, ONB).background.verdict, "FAIL", bad);
  }
  const css = src["components/app-chrome/scope-chrome.css"].replace("rc-circuit.svg", "other-bg.svg");
  assert.equal(chromeRow(mutate({ "components/app-chrome/scope-chrome.css": css }), roots, "/observability").background.verdict, "FAIL");
});

test("negative: an enumerated route list or a second route registry in AppShell fails every dimension (no silent PASS, no NOT_YET_MIGRATED)", () => {
  const shell = src["components/app-shell.tsx"].replace("const chrome = isPrimaryPath(pathname);", 'const ADOPTED_CHROME_ROUTES = ["/observability"];\n  const chrome = ADOPTED_CHROME_ROUTES.some((r) => pathname.startsWith(r));');
  const bad = mutate({ "components/app-shell.tsx": shell });
  const r = chromeRow(bad, adoptedRoots(bad), "/dashboard");
  assert.deepEqual([r.adoption, r.hero.verdict, r.menu.verdict, r.background.verdict], ["NOT_ADOPTED", "FAIL", "FAIL", "FAIL"]);
});

test("negative: a new NAV_ITEMS route bypassing the canonical adoption rule fails (isPrimaryPath not derived from NAV_ITEMS)", () => {
  const nav = src["lib/nav-items.ts"].replace(/return NAV_ITEMS\.some\(/, 'return ["/dashboard"].some(');
  const bad = mutate({ "lib/nav-items.ts": nav });
  assert.equal(chromeRow(bad, adoptedRoots(bad), "/today").hero.verdict, "FAIL");
  const extra = mutate({ "lib/nav-items.ts": src["lib/nav-items.ts"].replace("export const NAV_ITEMS: NavItem[] = [", 'export const NAV_ITEMS: NavItem[] = [\n  { href: "/newarea", label: "New", icon: Gauge },') });
  const row = chromeRow(extra, adoptedRoots(extra), "/newarea");
  assert.equal(row.adoption, "ADOPTED");
  assert.equal(row.hero.verdict, "FAIL", "a NAV_ITEMS route without a page file cannot silently PASS");
});

test("negative: a competing page <Hero> or a route-local sidebar in any primary route fails", () => {
  const f = "app/dashboard/page.tsx";
  assert.equal(chromeRow(mutate({ [f]: src[f] + `\nexport const H = () => <Hero tone="ok" title="x" />;` }), roots, "/dashboard").hero.verdict, "FAIL");
  assert.equal(chromeRow(mutate({ [f]: src[f] + "\nexport const S = () => <aside />;" }), roots, "/dashboard").menu.verdict, "FAIL");
});
