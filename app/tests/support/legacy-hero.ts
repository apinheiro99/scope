// Page-Hero detector (Taiga Issue #404 engine, inverted by Task #859): static TypeScript-AST analysis of a route's import graph.
// Since the shared AppShell chrome covers every primary route, the shared <Hero> must NOT appear in any route-owned graph (Story #858).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ts } from "./web-deps.ts";

export const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");
export const SRC = path.join(WEB_ROOT, "src");
const SCOPE_UI_DIR = path.join(SRC, "components", "scope-ui");
export const HERO_FILE = path.join(SCOPE_UI_DIR, "hero.tsx");
const SCOPE_FILE = path.join(SCOPE_UI_DIR, "scope.tsx");
const SCOPE_UI_BARREL = path.join(SCOPE_UI_DIR, "index.ts");

const EXTENSIONS = [".tsx", ".ts"];

function resolveLocalImport(spec: string, fromFile: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = path.join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(fromFile), spec);
  else return null; // package import
  const candidates = [
    base,
    ...EXTENSIONS.map((e) => base + e),
    ...EXTENSIONS.map((e) => path.join(base, "index" + e)),
  ];
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

// className of a <Scope>: the literal text, or null when it is not statically readable
type FileFacts = { imports: string[]; heroElements: { hasTone: boolean }[]; scopeClasses: (string | null)[] };
const cache = new Map<string, FileFacts>();

function analyse(file: string): FileFacts {
  const hit = cache.get(file);
  if (hit) return hit;
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const imports: string[] = [];
  const heroLocalNames = new Set<string>(); // local identifiers bound to the shared Hero
  const namespaceNames = new Set<string>(); // `import * as ui from scope-ui` → <ui.Hero>
  const scopeLocalNames = new Set<string>(); // local identifiers bound to the shared Scope

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const resolved = resolveLocalImport(stmt.moduleSpecifier.text, file);
    if (!resolved) continue;
    imports.push(resolved);
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      if (resolved === SCOPE_UI_BARREL) namespaceNames.add(bindings.name.text);
      continue;
    }
    for (const el of bindings.elements) {
      const imported = (el.propertyName ?? el.name).text;
      const isHero =
        (resolved === SCOPE_UI_BARREL && imported === "Hero") || (resolved === HERO_FILE && imported === "Hero");
      if (isHero) heroLocalNames.add(el.name.text);
      const isScope =
        (resolved === SCOPE_UI_BARREL && imported === "Scope") || (resolved === SCOPE_FILE && imported === "Scope");
      if (isScope) scopeLocalNames.add(el.name.text);
    }
  }

  const heroElements: { hasTone: boolean }[] = [];
  const scopeClasses: (string | null)[] = [];
  const classNameOf = (n: ts.JsxOpeningElement | ts.JsxSelfClosingElement): string | null => {
    const attr = n.attributes.properties.find(
      (a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === "className",
    );
    const init = attr?.initializer;
    if (!init) return "";
    if (ts.isStringLiteral(init)) return init.text;
    if (ts.isJsxExpression(init) && init.expression) {
      const e = init.expression;
      if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    }
    return null;
  };
  const hasTone = (n: ts.JsxOpeningElement | ts.JsxSelfClosingElement) =>
    n.attributes.properties.some(
      (a) => ts.isJsxSpreadAttribute(a) || (ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === "tone"),
    );
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName;
      if (ts.isIdentifier(tag) && scopeLocalNames.has(tag.text)) scopeClasses.push(classNameOf(node));
      if (ts.isIdentifier(tag) && heroLocalNames.has(tag.text)) heroElements.push({ hasTone: hasTone(node) });
      if (
        ts.isPropertyAccessExpression(tag) &&
        ts.isIdentifier(tag.expression) &&
        namespaceNames.has(tag.expression.text) &&
        tag.name.text === "Hero"
      ) {
        heroElements.push({ hasTone: hasTone(node) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const facts = { imports, heroElements, scopeClasses };
  cache.set(file, facts);
  return facts;
}

/** Walk the page's local import graph; collect every shared <Hero> element and the file rendering it. */
function findHeroes(pageFile: string): { file: string; hasTone: boolean }[] {
  const seen = new Set<string>();
  const queue = [pageFile];
  const found: { file: string; hasTone: boolean }[] = [];
  while (queue.length) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const facts = analyse(file);
    for (const h of facts.heroElements) found.push({ file, hasTone: h.hasTone });
    queue.push(...facts.imports);
  }
  return found;
}

/** Files in the route's import graph that render the shared scope-ui <Hero> (tone or not). Primary routes must have none: AppShell owns the hero. */
export function competingHeroes(href: string): { file: string; hasTone: boolean }[] {
  const pageFile = path.join(SRC, "app", ...href.split("/").filter(Boolean), "page.tsx");
  return fs.existsSync(pageFile) ? findHeroes(pageFile) : [];
}
