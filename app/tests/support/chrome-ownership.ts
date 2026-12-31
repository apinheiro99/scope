// Shared app-chrome ownership detectors (Taiga Task #770, Story #719). Pure functions over a source map {path relative to web/src -> text},
// so the production check and the negative fixtures run the SAME detector: a fixture is the real tree with one deliberate violation.
// Final model (Story #858 / Task #859): AppShell derives chrome adoption from NAV_ITEMS (isPrimaryPath), so EVERY primary route and its
// descendants must PASS shared Hero/Menu/Background ownership. There is no migration state: a route the rule does not cover FAILs.
// legacy-hero.ts only supports the negative "no competing page <Hero>" check; it no longer defines a page-Hero requirement.
import fs from "node:fs";
import path from "node:path";
import { SRC } from "./legacy-hero.ts";

export type Sources = Record<string, string>;
export type SharedVerdict = "PASS" | "FAIL";
export type Dimension = { verdict: SharedVerdict; detail: string };
export type ChromeRow = { route: string; adoption: "ADOPTED" | "NOT_ADOPTED"; hero: Dimension; menu: Dimension; background: Dimension };

const SHELL = "components/app-shell.tsx";
const TOPBAR = "components/app-chrome/scope-topbar.tsx";
const CHROME_CSS = "components/app-chrome/scope-chrome.css";
const NAV_FILE = "lib/nav-items.ts";
const CIRCUIT = "rc-circuit.svg";
const WORDMARK = "scope-wordmark-approved";

export function loadSources(root = SRC): Sources {
  const out: Sources = {};
  const walk = (d: string): void => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (/\.(tsx?|css)$/.test(n)) out[path.relative(root, p).split(path.sep).join("/")] = fs.readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
}

const NAV_HREF = /\bhref:\s*"(\/[a-z][a-z-]*)"/g;

/** Primary destinations: the hrefs defined once in NAV_ITEMS. */
export const navHrefs = (src: Sources): string[] => [...(src[NAV_FILE] ?? "").matchAll(NAV_HREF)].map((m) => m[1]);

/** The ONE adoption rule: AppShell asks isPrimaryPath(pathname), which is derived from NAV_ITEMS. Returns why it is broken, or null. */
export function adoptionRuleProblem(src: Sources): string | null {
  const shell = src[SHELL] ?? "";
  if (/ADOPTED_CHROME_ROUTES|const\s+CHROME_ROUTES/.test(shell)) return "AppShell keeps an enumerated route list instead of the NAV_ITEMS-derived rule";
  if (!/const chrome = isPrimaryPath\(pathname\);/.test(shell)) return "AppShell does not derive `chrome` from isPrimaryPath(pathname)";
  if ((shell.match(/isPrimaryPath\(/g) ?? []).length !== 1) return "the adoption predicate must be evaluated exactly once";
  const nav = src[NAV_FILE] ?? "";
  if (!/export function isPrimaryPath[^{]*\{\s*return NAV_ITEMS\.some\(/.test(nav)) return "isPrimaryPath must be derived from NAV_ITEMS (no second route list)";
  return null;
}

/** Roots covered by the adoption rule (all NAV_ITEMS hrefs), or [] when the rule is broken. */
export function adoptedRoots(src: Sources): string[] {
  return adoptionRuleProblem(src) ? [] : navHrefs(src);
}

/** The rule is prefix-based (isActivePath), so descendants are adopted too. */
export const isAdopted = (roots: string[], href: string): boolean => roots.some((r) => href === r || href.startsWith(r + "/"));

/** Page routes under a primary root that are not NAV_ITEMS rows (e.g. /pipeline/[id] is skipped as dynamic; /observability/onboarding counts), derived from src/app. */
export function adoptedDescendants(src: Sources, roots: string[]): string[] {
  const hrefs = Object.keys(src)
    .filter((f) => /^app\/.+\/page\.tsx$/.test(f))
    .map((f) => "/" + f.slice(4, -"/page.tsx".length));
  return hrefs.filter((h) => roots.some((r) => h.startsWith(r + "/"))).sort();
}

const IMPORT = /(?:from|import)\s+["']((?:@\/|\.)[^"']*)["']/g;
// Shared design-system code is not route-owned: do not traverse into it, or the barrel drags every shared asset into every route.
const SHARED = /^(components\/(scope-ui|ui|app-chrome)\/|lib\/)/;

function resolve(src: Sources, spec: string, from: string): string | null {
  const base = spec.startsWith("@/") ? spec.slice(2) : path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  return [base, base + ".tsx", base + ".ts", base + ".css", base + "/index.tsx", base + "/index.ts"].find((c) => c in src) ?? null;
}

/** Route-owned files: the page plus its local import graph, not traversing shared design-system modules. */
export function routeOwnedFiles(src: Sources, href: string): string[] {
  const page = `app${href}/page.tsx`;
  const seen = new Set<string>();
  const queue = page in src ? [page] : [];
  while (queue.length) {
    const f = queue.shift()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const m of src[f].matchAll(IMPORT)) {
      const r = resolve(src, m[1], f);
      if (r && !SHARED.test(r) && r !== SHELL) queue.push(r);
    }
  }
  return [...seen];
}

const importsChrome = (t: string) => /from\s+["'][^"']*app-chrome\//.test(t) || /import\s+["'][^"']*app-chrome\//.test(t);
const pass = (detail: string): Dimension => ({ verdict: "PASS", detail });
const fail = (detail: string): Dimension => ({ verdict: "FAIL", detail });

/** Hero: AppShell is the only <ScopeTopbar> mount, and the route graph neither mounts it nor renders a competing hero/header. */
export function heroOwnership(src: Sources, href: string): Dimension {
  const mounts = Object.keys(src).filter((f) => /<ScopeTopbar\b/.test(src[f]));
  if (mounts.length !== 1 || mounts[0] !== SHELL) return fail(`<ScopeTopbar> mounted by [${mounts.join(", ")}], expected only ${SHELL}`);
  const files = routeOwnedFiles(src, href);
  if (!files.length) return fail(`no page file at app${href}/page.tsx`);
  for (const f of files) {
    if (/<ScopeTopbar\b/.test(src[f]) || importsChrome(src[f])) return fail(`route-local shared-topbar ownership in ${f}`);
    if (/<Hero\b/.test(src[f])) return fail(`route-local <Hero> competes with the AppShell top hero in ${f}`);
    if (/data-testid=["']scope-topbar["']/.test(src[f])) return fail(`route-local copy of the topbar test id in ${f}`);
  }
  return pass(`one <ScopeTopbar> in ${SHELL}; ${files.length} route-owned file(s) mount no topbar/Hero`);
}

/** Menu: NAV_ITEMS is defined once and consumed by AppShell + MobileNav; route files define no second primary sidebar. */
export function menuOwnership(src: Sources, href: string): Dimension {
  const defs = Object.keys(src).filter((f) => /\b(?:const|let|var)\s+NAV_ITEMS\b/.test(src[f]));
  if (defs.length !== 1 || defs[0] !== NAV_FILE) return fail(`NAV_ITEMS defined in [${defs.join(", ")}], expected only ${NAV_FILE}`);
  for (const f of ["components/app-shell.tsx", "components/mobile-nav.tsx"]) {
    if (!/import\s*\{[^}]*\bNAV_ITEMS\b[^}]*\}\s*from\s*["']@\/lib\/nav-items["']/.test(src[f] ?? "")) return fail(`${f} does not consume NAV_ITEMS from @/lib/nav-items`);
  }
  for (const f of routeOwnedFiles(src, href)) {
    // Contextual sub-navigation (tabs inside Observability) is allowed; a primary-menu clone is a sidebar or a route-link array of 3+ entries.
    if (/<aside\b/.test(src[f])) return fail(`second sidebar (<aside>) in ${f}`);
    const hrefs = [...src[f].matchAll(/\bhref:\s*["']\/[a-z][a-z-]*["']/g)].length;
    if (hrefs >= 3) return fail(`second primary-navigation array (${hrefs} route hrefs) in ${f}`);
  }
  return pass(`NAV_ITEMS defined once in ${NAV_FILE}; AppShell and MobileNav consume it; no route-local sidebar/primary array`);
}

/** Background/branding: rc-circuit.svg is owned by scope-chrome.css and the approved wordmark by ScopeTopbar; routes own neither. */
export function backgroundOwnership(src: Sources, href: string): Dimension {
  const circuit = Object.keys(src).filter((f) => src[f].includes(CIRCUIT));
  if (circuit.length !== 1 || circuit[0] !== CHROME_CSS) return fail(`${CIRCUIT} referenced by [${circuit.join(", ")}], expected only ${CHROME_CSS}`);
  const wordmark = Object.keys(src).filter((f) => src[f].includes(WORDMARK));
  if (wordmark.length !== 1 || wordmark[0] !== TOPBAR) return fail(`${WORDMARK} referenced by [${wordmark.join(", ")}], expected only ${TOPBAR}`);
  const urls = new Set([...src[CHROME_CSS].matchAll(/url\(["']?([^"')]+)["']?\)/g)].map((m) => m[1]));
  if (urls.size !== 1 || ![...urls][0].endsWith(CIRCUIT)) return fail(`${CHROME_CSS} paints [${[...urls].join(", ")}], expected only ${CIRCUIT}`);
  for (const f of routeOwnedFiles(src, href)) {
    if (/\/brand\/|design-references|scope-chrome|rc-circuit/.test(src[f])) return fail(`route-local brand/background asset or chrome stylesheet in ${f}`);
    if (/url\(["']?\/(?!api\/)/.test(src[f])) return fail(`route-local background url() in ${f}`);
  }
  return pass(`${CIRCUIT} only in ${CHROME_CSS}; ${WORDMARK} only in ${TOPBAR}; route files reference no brand/background asset`);
}

export function chromeRow(src: Sources, roots: string[], route: string): ChromeRow {
  if (!isAdopted(roots, route)) {
    const f = fail(adoptionRuleProblem(src) ?? `${route} is not covered by the NAV_ITEMS-derived AppShell chrome`);
    return { route, adoption: "NOT_ADOPTED", hero: f, menu: f, background: f };
  }
  return { route, adoption: "ADOPTED", hero: heroOwnership(src, route), menu: menuOwnership(src, route), background: backgroundOwnership(src, route) };
}
