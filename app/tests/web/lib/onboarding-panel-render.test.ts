// Taiga Task #672: rendered DOM of the shared Onboarding panel chrome (disclosure state, a11y attributes, help, glossary).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const req = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createElement } = req("react");
const { renderToStaticMarkup } = req("react-dom/server");
// Needs the web tsconfig JSX runtime: TSX_TSCONFIG_PATH=web/tsconfig.json node --import tsx --test <this file>.
// Under the plain `node --test` runner (no JSX transform) it skips instead of failing.
let mod: typeof import("../../../web/src/components/onboarding/panel.tsx") | null = null;
try { mod = await import("../../../web/src/components/onboarding/panel.tsx"); } catch { mod = null; }
const skip = mod === null;

test("a panel renders collapsed by default with an accessible disclosure and its help text", { skip }, () => {
  const html = renderToStaticMarkup(createElement(mod!.Panel, { id: "p1", title: "Providers", help: "What this panel is." }, createElement("p", null, "body")));
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /aria-controls="p1-body"/);
  assert.match(html, /id="p1-body"[^>]*hidden/);
  assert.match(html, /What this panel is\./);
  assert.match(html, /aria-labelledby="p1-title"/);
});

test("a panel can open expanded", { skip }, () => {
  const html = renderToStaticMarkup(createElement(mod!.Panel, { id: "p2", title: "T", help: "h", defaultOpen: true }, "x"));
  assert.match(html, /aria-expanded="true"/);
  assert.doesNotMatch(html, /id="p2-body"[^>]*hidden/);
});

test("sortable header exposes aria-sort", { skip }, () => {
  const th = renderToStaticMarkup(createElement("table", null, createElement("thead", null, createElement("tr", null, createElement(mod!.SortTh, { label: "Held", k: "held", sort: { key: "held", dir: "desc" }, onSort: () => undefined, title: "def" })))));
  assert.match(th, /aria-sort="descending"/);
  assert.match(th, /Held ▼/);
  assert.match(th, /title="def"/);
});
