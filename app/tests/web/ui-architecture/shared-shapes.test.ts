// Run: node --test tests/web/ui-architecture/shared-shapes.test.ts
//
// One owner per shape: a screen composes Card, Badge, Button, DataTable and PageHeader and never draws its own copy.
// Owners and exceptions: docs/ARCHITECTURE.md#web-design-system, "Shared shapes".
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ts } from "../../support/web-deps.ts";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../web/src");

/** The owners themselves, the app shell and the first-run resume import widget. */
const NOT_SCANNED = ["components/ui/", "components/scope-ui/", "components/app-chrome/", "components/cv/cv-ingest.tsx"];

const ALLOWED: Record<string, string> = {
  "components/home/first-run-home.tsx h1": "one-time welcome screen with its own display title",
};

const CONTAINERS = new Set(["div", "section", "article", "li", "ul", "ol", "p", "details", "header", "aside"]);
const PAGE_HEADERS = new Set(["h1"]);

function shapeOf(tag: string, classes: Set<string>): string | null {
  const some = (re: RegExp) => [...classes].some((c) => re.test(c));
  const bordered = classes.has("border");
  if (PAGE_HEADERS.has(tag)) return "h1";
  if (tag === "table") return "table";
  if (CONTAINERS.has(tag) && bordered && some(/^rounded-(lg|xl|2xl)$/) && some(/^bg-/) && some(/^p[xy]?-/)) return "card";
  if (tag === "span" && bordered && classes.has("rounded-full") && some(/^px-/)) return "pill";
  if (tag === "button" && some(/^px-/) && some(/^bg-(brand|action-\w+)$/)) return "button";
  return null;
}

function classesOf(element: ts.JsxOpeningLikeElement): Set<string> {
  const attribute = element.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === "className");
  const literals: string[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) literals.push(node.text);
    ts.forEachChild(node, collect);
  };
  if (attribute?.initializer) collect(attribute.initializer);
  return new Set(literals.join(" ").split(/\s+/));
}

function copiesIn(name: string, source: string): string[] {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const shape = shapeOf(node.tagName.getText(), classesOf(node));
      if (shape) found.push(`${name} ${shape}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

test("the guard recognizes a hand-made copy of each shape", () => {
  const copies = [
    `<div className="rounded-xl border bg-surface p-4" />`,
    `<span className={cn("rounded-full border px-2", tone)} />`,
    `<button className="bg-brand px-3 py-2" />`,
    `<h1>Title</h1>`,
    `<table />`,
  ];
  assert.deepEqual(copies.flatMap((c) => copiesIn("x.tsx", `const x = ${c};`)), ["x.tsx card", "x.tsx pill", "x.tsx button", "x.tsx h1", "x.tsx table"]);
});

test("no screen draws its own card, pill, button, table or page header", () => {
  const screens = fs.readdirSync(SRC, { recursive: true }).map((f) => String(f).split(path.sep).join("/"))
    .filter((f) => f.endsWith(".tsx") && !NOT_SCANNED.some((prefix) => f.startsWith(prefix)));
  const copies = screens.flatMap((f) => copiesIn(f, fs.readFileSync(path.join(SRC, f), "utf8")));
  assert.deepEqual(copies.filter((c) => !(c in ALLOWED)), [], "use Card, Badge, Button, DataTable or PageHeader");
  assert.deepEqual(Object.keys(ALLOWED).filter((a) => !copies.includes(a)), [], "stale exception: remove it from ALLOWED");
});
