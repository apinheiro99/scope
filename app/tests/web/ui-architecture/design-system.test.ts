// Run: node --test tests/web/ui-architecture/design-system.test.ts
//
// UI architecture guardrail (Task #883, Story #882): theme ownership.
//   A. Semantic/control variables are defined only by their owner files.
//   B. Production code does not map semantic state to direct Tailwind palette classes
//      (red/amber/emerald/sky/zinc/...), and there is one interface: no theme switch or variant,
//      except the documented allowlist (docs/ARCHITECTURE.md#web-design-system "Allowed exceptions").
//   C. Native selects are governed: the control base layer styles option, and every <select>
//      in production is the shared <Select> (no raw <select> outside ui/control.tsx).
//   D. docs/ARCHITECTURE.md#web-design-system exists.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ts } from "../../support/web-deps.ts";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../web");
const SRC = path.join(WEB, "src");
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}
const FILES = walk(SRC);
const read = (f: string) => fs.readFileSync(f, "utf8");

// Files allowed to keep direct palette classes (documented in ARCHITECTURE.md#web-design-system).
const PALETTE_ALLOW: Record<string, string> = {
};

test("A. control and status tokens are defined only by their owner files", () => {
  const OWNERS = new Set(["app/globals.css", "styles/tokens.css"]);
  const css = [path.join(SRC, "app/globals.css"), path.join(SRC, "styles/tokens.css")];
  const allCss = fs.readdirSync(SRC, { recursive: true }).map(String).filter((f) => f.endsWith(".css"));
  for (const f of allCss) {
    const r = f.split(path.sep).join("/");
    if (OWNERS.has(r)) continue;
    const text = read(path.join(SRC, f));
    assert.ok(!/--(control|action|dash)-[\w-]+\s*:/.test(text), `${r} redefines a canonical control/action/dash token`);
  }
  assert.ok(css.every((f) => fs.existsSync(f)));
  const tokens = read(css[1]);
  assert.ok(/--control-popup-bg:/.test(tokens), "tokens.css must own --control-popup-bg");
  assert.equal((tokens.match(/^\s*--control-bg:/gm) ?? []).length, 1, "--control-bg defined once");
});

test("B. no direct semantic palette classes", () => {
  const PALETTE = /\b(?:text|bg|border|ring|fill|stroke|from|to|via|accent|divide|outline)-(?:red|amber|emerald|green|sky|blue|zinc|gray|orange|yellow|rose|slate|neutral|stone)-\d{2,3}\b/;
  const bad: string[] = [];
  for (const f of FILES) {
    const r = rel(f);
    const text = read(f);
    text.split("\n").forEach((line, i) => {
      if (PALETTE.test(line) && !(r in PALETTE_ALLOW)) bad.push(`${r}:${i + 1} palette`);
    });
  }
  assert.deepEqual(bad, []);
});

test("B2. one dark interface: no theme switch, light values or theme variants", () => {
  const SWITCH = /\b(?:dark|light):[a-z[]|prefers-color-scheme|\.dark\b|scope:theme|classList\.\w+\("dark"|themechange/;
  const styles = fs.readdirSync(SRC, { recursive: true }).map((f) => path.join(SRC, String(f))).filter((f) => f.endsWith(".css"));
  assert.deepEqual([...FILES, ...styles].filter((f) => SWITCH.test(read(f))).map(rel), []);
  const tokens = read(path.join(SRC, "styles/tokens.css"));
  assert.match(tokens, /:root\s*\{\s*color-scheme: dark;/);
  assert.equal((tokens.match(/^\s*--bg:/gm) ?? []).length, 1, "one page ground");
});

test("C. native selects are governed", () => {
  const tokens = read(path.join(SRC, "styles/tokens.css"));
  assert.match(tokens, /select option[\s\S]*?background-color:\s*var\(--control-popup-bg\)/, "option base style missing");
  assert.match(tokens, /select option[\s\S]*?color:\s*var\(--control-fg\)/);
  const raw = FILES.filter((f) => rel(f) !== "components/ui/control.tsx" && /<select\b/.test(read(f)) && !/^\s*\/\//.test(read(f)))
    .filter((f) => !rel(f).startsWith("lib/"))
    .map(rel);
  assert.deepEqual(raw, [], "raw <select> found; use <Select> from @/components/ui/control");
  const obs = read(path.join(SRC, "components/observability/onboarding-observability-view.tsx"));
  assert.match(obs, /<Select\b/);
  assert.doesNotMatch(obs, /bg-transparent/);
  const cfg = read(path.join(SRC, "components/config/retrieval-retry-card.tsx"));
  assert.match(cfg, /<Select\b/);
  assert.match(cfg, /<Input\b/);
});

test("C2. Badge tones come from semantic tokens", () => {
  const badge = read(path.join(SRC, "components/ui/badge.tsx"));
  for (const t of ["dash-ok", "dash-warn", "dash-error", "dash-info", "dash-neutral"]) assert.ok(badge.includes(t), t);
});

test("D. centralized Design System section exists and every code reference resolves to a real section", () => {
  const doc = path.resolve(WEB, "../docs/ARCHITECTURE.md");
  assert.ok(fs.existsSync(doc));
  const text = fs.readFileSync(doc, "utf8");
  assert.match(text, /^## Web design system$/m, "canonical Web design system section missing");
  const headings = new Set([...text.matchAll(/^#{2,4}\s+(.+?)\s*$/gm)].map((m) => m[1]));
  const unresolved: string[] = [];
  for (const f of [...FILES, path.join(SRC, "styles/tokens.css")]) {
    const body = read(f);
    for (const m of body.matchAll(/DESIGN-SYSTEM\.md[:\s]*\(?\s*"([^"]+)"/g)) {
      if (!headings.has(m[1])) unresolved.push(`${rel(f)} -> "${m[1]}"`);
    }
  }
  const css = read(path.join(SRC, "styles/tokens.css"));
  for (const m of css.matchAll(/DESIGN-SYSTEM\.md[:\s]*\(?\s*"([^"]+)"/g)) if (!headings.has(m[1])) unresolved.push(`tokens.css -> "${m[1]}"`);
  assert.deepEqual([...new Set(unresolved)], []);
});

// Files that may keep literal colors (brand/chrome art, decorative embedded CSS, hash-derived avatars,
// chart series, shell meta). Listed in docs/ARCHITECTURE.md#web-design-system "Allowed exceptions".
const LITERAL_ALLOW: Record<string, string> = {
  "app/layout.tsx": "theme-color meta",
  "components/hero-glow.tsx": "shader canvas art",
  "components/scope-ui/hero.tsx": "brand art",
  "components/company-logo.tsx": "hash-derived avatar hue",
  "components/onboarding/console/console.tsx": "hash-derived monogram hue",
  "components/mobile-nav.tsx": "drawer scrim CSS",
  "components/apply/apply-backdrop.tsx": "decorative backdrop",
  "components/explore/first-score-view.tsx": "decorative embedded CSS",
};
function literalColorLines(text: string): string[] {
  const out: string[] = [];
  text.split("\n").forEach((raw, i) => {
    let line = raw.replace(/var\(--[\w-]+,\s*(?:#[0-9a-fA-F]+|(?:rgba?|hsla?)\([^)]*\))\)/g, "");
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
    line = line.replace(/\/\/.*$/, "");
    if (/#(?=[0-9a-fA-F]*[a-fA-F])(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\b(?:rgba?|hsla?)\(/.test(line)) out.push(`${i + 1}`);
  });
  return out;
}

test("E. no direct hex/rgb/hsl semantic color literals outside the documented allowlist", () => {
  const bad: string[] = [];
  for (const f of FILES) {
    const r = rel(f);
    if (r in LITERAL_ALLOW) continue;
    for (const ln of literalColorLines(read(f))) bad.push(`${r}:${ln}`);
  }
  assert.deepEqual(bad, []);
  // every allowlisted file must still need its exception (no stale entries)
  const stale = Object.keys(LITERAL_ALLOW).filter((r) => literalColorLines(read(path.join(SRC, r))).length === 0);
  assert.deepEqual(stale, []);
  // the detector itself catches a representative semantic literal
  assert.equal(literalColorLines('<div className="border-[#22c55e] bg-[#22c55e]/15" />').length, 1);
  assert.equal(literalColorLines('<div className="text-[var(--ok,#86efac)]" />').length, 0);
});

test("F. raw input/textarea/select never own their background; shared controls own it", () => {
  const bad: string[] = [];
  for (const f of FILES) {
    if (rel(f) === "components/ui/control.tsx") continue;
    const sf = ts.createSourceFile(f, read(f), ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const consts = new Map<string, string>();
    const collect = (n: import("typescript").Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) consts.set(n.name.text, n.initializer.getText(sf));
      ts.forEachChild(n, collect);
    };
    collect(sf);
    const visit = (n: import("typescript").Node) => {
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        const tag = n.tagName.getText(sf);
        if (["input", "textarea", "select"].includes(tag)) {
          const attrs = n.attributes.properties.filter(ts.isJsxAttribute);
          const cn = attrs.find((a) => a.name.getText(sf) === "className");
          let text = cn?.initializer?.getText(sf) ?? "";
          const id = text.match(/^\{\s*([A-Za-z_]\w*)\s*\}$/);
          if (id && consts.has(id[1])) text += consts.get(id[1]);
          const bare = attrs.some((a) => a.name.getText(sf) === "data-control");
          if (/\bbg-/.test(text) && !bare) bad.push(`${rel(f)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1} <${tag}> sets bg-*`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  assert.deepEqual(bad, []);
  const tokens = read(path.join(SRC, "styles/tokens.css"));
  assert.match(tokens, /textarea\s*\{\s*background-color:\s*var\(--control-bg\)/);
  assert.match(tokens, /\[data-control="bare"\]/);
});

test("G. action fills use the action foreground token", () => {
  const bad = FILES.filter((f) => read(f).split("\n").some((l) => /\bbg-action-(?:primary|danger)\b/.test(l) && /\btext-white\b/.test(l))).map(rel);
  assert.deepEqual(bad, []);
  const used = FILES.some((f) => /\btext-action-fg\b/.test(read(f)));
  assert.ok(used, "--action-fg must have consumers");
});
