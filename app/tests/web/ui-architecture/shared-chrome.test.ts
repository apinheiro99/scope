// Run: node --test tests/web/ui-architecture/shared-chrome.test.ts
//
// Task #769 (Story #719) source contract: every page shares ONE app chrome owned by AppShell.
// Static checks only; the real DOM/CSS parity is proven in the browser (see the Task #769 evidence comment). The route-by-route
// Hero/Menu/Background guard for all sidebar routes is Task #770, not this file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isPrimaryPath } from "../../../web/src/lib/nav-items.ts";

const SRC = join(import.meta.dirname, "..", "..", "..", "web", "src");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const shell = read("components/app-shell.tsx");

const walk = (d: string, out: string[] = []): string[] => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    statSync(p).isDirectory() ? walk(p, out) : /\.(tsx?|css)$/.test(n) && out.push(p);
  }
  return out;
};
const all = walk(SRC);

test("AppShell has ONE adoption rule, derived from NAV_ITEMS: every primary route and its descendants, no enumerated list", () => {
  assert.ok(!/ADOPTED_CHROME_ROUTES/.test(shell), "the two-root opt-in list is retired");
  assert.equal((shell.match(/isPrimaryPath\(/g) ?? []).length, 1, "the predicate must be evaluated once");
  assert.match(shell, /const chrome = isPrimaryPath\(pathname\);/);
  const nav = read("lib/nav-items.ts");
  assert.match(nav, /export function isPrimaryPath\([^)]*\)[^{]*\{\s*return NAV_ITEMS\.some\(\(i\) => isActiveItem\(i, pathname\)\);/);
  // the only page without the chrome is the root first-run takeover; detail pages outside a menu href (posting, apply) belong to an entry
  const pages = all.filter((f) => /[\\/]page\.tsx$/.test(f)).map((f) => "/" + f.slice(join(SRC, "app").length + 1).replace(/[\\/]?page\.tsx$/, "").replace(/\\/g, "/"));
  const outside = pages.filter((p) => !isPrimaryPath(p)).sort();
  assert.deepEqual(outside, ["/"]);
});

test("chrome accent/glow/edge values come from one token owner (styles/tokens.css); scope-chrome.css and routes hold no accent literals", () => {
  const css = read("components/app-chrome/scope-chrome.css");
  const tokens = read("styles/tokens.css");
  for (const v of ["--chrome-accent", "--chrome-accent-bright", "--chrome-accent-rgb", "--chrome-glow-rgb", "--chrome-edge-rgb", "--chrome-deep-rgb"]) {
    assert.equal((tokens.match(new RegExp(`^\\s*${v}:`, "gm")) ?? []).length, 1, `${v} defined once in tokens.css`);
    assert.ok(css.includes(`var(${v})`) || css.includes(`rgba(var(${v})`), `${v} consumed by scope-chrome.css`);
  }
  assert.ok(!/#ff2a45|#ff4d63|255,\s*42,\s*69|255,\s*31,\s*61|255,\s*60,\s*85|60,\s*0,\s*10\b/i.test(css), "no direct accent literal in scope-chrome.css");
  const owners = all.filter((f) => !/styles[\\/]tokens\.css$/.test(f) && /--chrome-accent(-bright|-rgb)?:|--chrome-glow-rgb:|--chrome-edge-rgb:|--chrome-deep-rgb:/.test(readFileSync(f, "utf8")));
  assert.deepEqual(owners, [], "only tokens.css defines the chrome palette");
  // the regression: swapping the token value recolors the chrome without touching any route or the stylesheet
  const swapped = tokens.replace("--chrome-accent: #ff2a45;", "--chrome-accent: #00aaff;");
  assert.notEqual(swapped, tokens);
  assert.ok(/var\(--chrome-accent\)/.test(css) && !css.includes("#00aaff"), "stylesheet needs no edit when the token changes");
});

test("ALL shared-shell accent consumers derive from the chrome tokens: topbar glow, sidebar active/chip, mobile nav, docked badge", () => {
  const tokens = read("styles/tokens.css");
  const css = read("components/app-chrome/scope-chrome.css");
  const topbar = read("components/app-chrome/scope-topbar.tsx");
  // 1. ScopeTopbar: no inline glow or red literal; the wordmark glow is a class fed by --chrome-accent-rgb
  assert.ok(!/drop-shadow|rgba?\(|#[0-9a-f]{3,6}\b/i.test(topbar.replace(/\/brand\/[\w.-]+/g, "")), "ScopeTopbar holds no inline color/glow");
  assert.match(topbar, /scope-topbar-wordmark/);
  assert.match(css, /\.scope-topbar-wordmark\s*\{[^}]*rgba\(var\(--chrome-accent-rgb\)/);
  // 2. the shell navigation surfaces take the same values through the --brand* remap that tokens.css scopes to the shell only
  const remap = tokens.match(/\.scope-chrome aside,\s*\.scope-shell-accent\s*\{([^}]*)\}/);
  assert.ok(remap, "shell-scoped --brand remap missing");
  assert.match(remap[1], /--brand:\s*var\(--chrome-accent\)/);
  assert.match(remap[1], /--brand-text:\s*var\(--chrome-accent-bright\)/);
  assert.match(remap[1], /--brand-soft:\s*rgba\(var\(--chrome-accent-rgb\)/);
  for (const v of ["--color-brand", "--color-brand-text", "--color-brand-soft"]) assert.match(remap[1], new RegExp(`${v}:\\s*(var\\(--chrome-accent|rgba\\(var\\(--chrome-accent-rgb)`), `${v} remapped (Tailwind utilities read it)`);
  // 3. every shell consumer sits inside that scope and carries no literal red: sidebar (aside under .scope-chrome), mobile header + drawer
  const mobile = read("components/mobile-nav.tsx");
  assert.equal((mobile.match(/scope-shell-accent/g) ?? []).length, 2, "mobile header and drawer both opt in");
  for (const [name, text] of [["app-shell.tsx", shell], ["mobile-nav.tsx", mobile], ["jobs/worker-pills.tsx", read("components/jobs/worker-pills.tsx")]] as const) {
    assert.ok(!/#(ff|dc|e2)[0-9a-f]{4}\b|rgba?\(\s*2[0-9]{2}\s*,\s*[0-9]{1,2}\s*,\s*[0-9]{1,2}/i.test(text), `${name} must not hardcode accent color`);
  }
  assert.match(shell, /bg-brand-soft text-brand-text/, "sidebar active state keeps using the brand utilities that the shell remap feeds");
  // 4. only tokens.css assigns the shell --brand remap or the chrome palette; routes and components never redefine them
  const redefiners = all.filter((f) => !/styles[\\/]tokens\.css$/.test(f) && /--brand(-text|-soft)?\s*:|--chrome-[a-z-]+\s*:/.test(readFileSync(f, "utf8")) && !/app[\\/]globals\.css$/.test(f));
  assert.deepEqual(redefiners.map((f) => f.slice(SRC.length + 1)), []);
  // 5. regression: swapping the single token source reaches every consumer without any component edit
  const swapped = tokens.replace("--chrome-accent: #ff2a45;", "--chrome-accent: #00aaff;").replace("--chrome-accent-rgb: 255, 42, 69;", "--chrome-accent-rgb: 0, 170, 255;");
  assert.notEqual(swapped, tokens);
  assert.ok(/--brand:\s*var\(--chrome-accent\)/.test(swapped) && /rgba\(var\(--chrome-accent-rgb\)/.test(css));
});

test("the shared topbar is mounted from AppShell only, and the old route-local copies are gone", () => {
  const mounts = all.filter((f) => /<ScopeTopbar\b/.test(readFileSync(f, "utf8")));
  assert.deepEqual(mounts.map((f) => f.slice(SRC.length + 1)), ["components/app-shell.tsx"]);
  assert.ok(!existsSync(join(SRC, "components/runtime-control/cyber-topbar.tsx")));
  assert.ok(!existsSync(join(SRC, "components/runtime-control/cyber.css")));
  assert.ok(all.every((f) => !/CyberTopbar|rc-cyber|rc-topbar/.test(readFileSync(f, "utf8").replace(/data-testid="rc-header"/g, ""))));
});

test("one chrome stylesheet and one circuit asset serve every route", () => {
  const sheets = all.filter((f) => /@import|\.css["']/.test(readFileSync(f, "utf8")) && /scope-chrome\.css/.test(readFileSync(f, "utf8")));
  assert.deepEqual(sheets.map((f) => f.slice(SRC.length + 1)), ["components/app-chrome/scope-topbar.tsx"]);
  const css = read("components/app-chrome/scope-chrome.css");
  const circuits = new Set([...css.matchAll(/url\("([^"]+)"\)/g)].map((x) => x[1]));
  assert.deepEqual([...circuits], ["/brand/rc-circuit.svg"]);
  assert.ok(!/rc-circuit|scope-chrome|ScopeTopbar/.test(read("app/observability/page.tsx")), "a page must not own chrome");
});

test("Observability no longer owns a page-level Hero or wordmark", () => {
  const page = read("app/observability/page.tsx");
  assert.ok(!/\bHero\b/.test(page) && !/wordmark/i.test(page));
});

test("the sidebar SCOPE logo is rendered only off the adopted routes", () => {
  const logo = shell.indexOf("scope-sidebar-logo.png");
  assert.ok(logo > 0);
  const guard = shell.lastIndexOf("{!chrome && (", logo);
  assert.ok(guard > 0 && guard < logo, "the logo card must sit inside {!chrome && (...)}");
});

test("adopted desktop sidebar owns Ask; the floating launcher is mobile-only there", () => {
  assert.match(shell, /\{chrome && \(\s*<button\s+onClick=\{\(\) => window\.dispatchEvent\(new CustomEvent\("co-assistant"\)\)\}/);
  assert.match(shell, /<AssistantConsole launcherMode=\{chrome \? "mobile-only" : "all"\} \/>/);
  const assistant = read("components/assistant-console.tsx");
  assert.match(assistant, /launcherMode === "mobile-only" && "md:hidden"/);
  assert.match(assistant, /addEventListener\("co-assistant"/);
});

test("negative fixture: a route-local topbar or its own circuit background is detected", () => {
  const offending = `import { ScopeTopbar } from "@/components/app-chrome/scope-topbar"; export default () => <ScopeTopbar />;`;
  assert.ok(/<ScopeTopbar\b/.test(offending), "the mount detector must catch a route-local topbar");
  const css = `.x{background:url("/brand/other-bg.svg")}`;
  assert.ok(![...css.matchAll(/url\("([^"]+)"\)/g)].every((x) => x[1] === "/brand/rc-circuit.svg"));
});
