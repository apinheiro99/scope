// Run: node --test tests/ui-architecture/status-pill-compliance.test.ts
//
// UI architecture guardrail (Taiga Issue #423) — PO rule:
//   Every status consumer uses the canonical status SEMANTICS; when the visual
//   representation is a pill/badge it uses the canonical <StatusBadge>.
// Two independent invariants, checked per area (Dashboard, Health, Config):
//   A. SEMANTICS — the area's import graph must not declare a local
//      status-word -> color/variant map (object literal) in the SYSTEM STATUS
//      domain: keyed by a canonical status type (RawStatus, PillStatus,
//      HealthSeverity, CanonicalSeverity/Status) or with no declared key type.
//      A map declared over another key type (e.g. Record<NextAction["tone"], …>:
//      urgency of the next action) belongs to another domain and is reported
//      as "not judged", not failed. Conditional chains are not analysed.
//      Consuming lib/status-canon.ts (presentationFor) / <StatusBadge> is the
//      compliant path; PASS needs evidence of that consumption, otherwise N/A.
//   B. VISUAL — an element is a locally-built status pill/badge when its className
//      is pill-shaped (`rounded-full`), interpolates the canonical presentation
//      output (`.classes` / `.dot`)
//      and renders the canonical label/icon (`.label` / `.Icon`) as content.
//      A pill-shaped chip showing its OWN label + count (e.g. Health hero
//      counters "Critical · 3") is a metric chip, not a status badge. Any
//      status pill FAILs; otherwise PASS when <StatusBadge> from
//      "@/components/scope-ui" is rendered, N/A when the area has no pill.
//      Cards/banners that consume the presentation (`.cardClasses`, rounded-lg)
//      are not pills: no exception list, the shape rule classifies them.
// Static analysis only (TypeScript AST) — no rendering, no CSS-value matching.
// scope-ui <StatusPill> (observability/runtime-state vocabulary) is a
// different domain and is deliberately NOT judged by this guardrail.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ts } from "../../support/web-deps.ts";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../web");
const SRC = path.join(WEB_ROOT, "src");
const SCOPE_UI_DIR = path.join(SRC, "components", "scope-ui");
const SCOPE_UI_BARREL = path.join(SCOPE_UI_DIR, "index.ts");
const STATUS_BADGE_FILE = path.join(SCOPE_UI_DIR, "status-badge.tsx");
const STATUS_CANON_FILE = path.join(SRC, "lib", "status-canon.ts");
const CANONICAL_FILES = new Set([STATUS_BADGE_FILE, STATUS_CANON_FILE]);

// Areas under test: label -> route (page.tsx under src/app/<route>).
const AREAS = [
  { label: "Dashboard / Automation Status", route: "today/systems" },
  { label: "Health", route: "observability/health" },
  { label: "Config", route: "config" },
];

const STATUS_WORDS = new Set([
  "ok", "error", "attention", "unknown", "idle", "healthy", "critical", "warning", "success", "disabled",
]);
// Types that ARE the system operational status vocabulary (status-canon,
// dashboard-status PillStatus, health-issues HealthSeverity).
const STATUS_DOMAIN_TYPES = /^(RawStatus|PillStatus|HealthSeverity|CanonicalSeverity|CanonicalStatus|MonitoredSystem\["severity"\])$/;
const EXTENSIONS = [".tsx", ".ts"];

function resolveLocalImport(spec: string, fromFile: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = path.join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(fromFile), spec);
  else return null;
  const candidates = [
    base,
    ...EXTENSIONS.map((e) => base + e),
    ...EXTENSIONS.map((e) => path.join(base, "index" + e)),
  ];
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile()) ?? null;
}

type FileFacts = {
  imports: string[];
  badgeElements: number; // <StatusBadge> bound to the shared component
  canonUse: boolean; // imports presentationFor/SEVERITY_*/DISABLED_* (status-canon) or status-tone
  localPills: string[]; // elements: pill-shaped className interpolating canonical presentation output
  localMaps: string[]; // status-word -> color-class maps in the system-status domain
  otherDomain: string[]; // same shape, but declared over a non-status key type
};
const cache = new Map<string, FileFacts>();

const isColorClass = (s: string) => /(^|\s)(text|bg|border)-/.test(s);
const isStr = (n: ts.Node): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
  ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);

function analyse(file: string): FileFacts {
  const hit = cache.get(file);
  if (hit) return hit;
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const imports: string[] = [];
  const badgeNames = new Set<string>();
  const nsNames = new Set<string>();
  let canonUse = false;

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const resolved = resolveLocalImport(stmt.moduleSpecifier.text, file);
    if (!resolved) continue;
    imports.push(resolved);
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      if (resolved === SCOPE_UI_BARREL) nsNames.add(bindings.name.text);
      continue;
    }
    for (const el of bindings.elements) {
      const imported = (el.propertyName ?? el.name).text;
      if (resolved === STATUS_CANON_FILE && /^(presentationFor|SEVERITY_|DISABLED_)/.test(imported)) canonUse = true;
      if (imported === "StatusBadge" && (resolved === SCOPE_UI_BARREL || resolved === STATUS_BADGE_FILE)) {
        badgeNames.add(el.name.text);
      }
    }
  }

  let badgeElements = 0;
  const localPills: string[] = [];
  const localMaps: string[] = [];
  const otherDomain: string[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const propName = (p: ts.ObjectLiteralElementLike): string | null => {
    const n = p.name;
    return n && (ts.isIdentifier(n) || ts.isStringLiteral(n)) ? n.text : null;
  };

  // literal text + interpolated expression text of a className initializer
  const classParts = (init: ts.Node | undefined) => {
    const literal: string[] = [];
    const exprs: string[] = [];
    const walk = (n: ts.Node, inExpr: boolean): void => {
      if (isStr(n)) return void (inExpr ? exprs.push(n.text) : literal.push(n.text));
      if (ts.isTemplateExpression(n)) {
        literal.push(n.head.text);
        for (const span of n.templateSpans) {
          walk(span.expression, true);
          literal.push(span.literal.text);
        }
        return;
      }
      if (ts.isJsxExpression(n) && n.expression) return walk(n.expression, false);
      if (ts.isConditionalExpression(n)) return void [n.whenTrue, n.whenFalse].forEach((c) => walk(c, false));
      if (inExpr || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isIdentifier(n)) {
        exprs.push(n.getText(sf));
      }
    };
    if (init) walk(init, false);
    return { literal: literal.join(" "), exprs: exprs.join(" ") };
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName;
      if (ts.isIdentifier(tag) && badgeNames.has(tag.text)) badgeElements++;
      if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression) && nsNames.has(tag.expression.text) && tag.name.text === "StatusBadge") {
        badgeElements++;
      }
      const cls = node.attributes.properties.find(
        (a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === "className",
      );
      if (cls) {
        const { literal, exprs } = classParts(cls.initializer);
        const pillShaped = /(^|\s)rounded-full(\s|$)/.test(literal);
        const usesCanonOutput = /\.(classes|dot)\b|TONE_CLASSES|DOT_CLASSES/.test(exprs);
        // A status pill shows the canonical label (and/or icon). A chip that
        // shows its own label + count (summary counters) is a metric chip.
        const kids = ts.isJsxOpeningElement(node) && ts.isJsxElement(node.parent) ? node.parent.children.map((c) => c.getText(sf)).join(" ") : "";
        const showsCanonLabel = /\.label\b|\.Icon\b|<Icon\b/.test(kids);
        if (pillShaped && usesCanonOutput && showsCanonLabel) {
          const name = ts.isIdentifier(tag) ? tag.text : tag.getText(sf);
          localPills.push(`line ${lineOf(node)}: <${name}> pill built from canonical output`);
        }
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      const hits = node.properties.filter((p) => {
        const name = propName(p);
        return !!name && STATUS_WORDS.has(name) && ts.isPropertyAssignment(p) && isStr(p.initializer) && isColorClass(p.initializer.text);
      });
      if (hits.length >= 2) {
        // The declared key type names the map's domain. Canonical status types
        // -> a duplicate of status-canon (violation). Any other declared key
        // type (e.g. NextAction["tone"]) -> another domain, out of scope.
        // No declaration -> the shared vocabulary decides (violation).
        const decl = ts.isVariableDeclaration(node.parent) ? node.parent.type : undefined;
        const keyType = decl && ts.isTypeReferenceNode(decl) && decl.typeArguments?.length ? decl.typeArguments[0].getText(sf) : null;
        const where = `line ${lineOf(node)}: {${hits.map(propName).join(", ")}} -> color classes`;
        if (keyType === null || STATUS_DOMAIN_TYPES.test(keyType)) localMaps.push(where);
        else otherDomain.push(`${where}, keyed by ${keyType}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const facts = { imports, badgeElements, canonUse, localPills, localMaps, otherDomain };
  cache.set(file, facts);
  return facts;
}

function graph(pageFile: string): string[] {
  const seen = new Set<string>();
  const queue = [pageFile];
  while (queue.length) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...analyse(file).imports);
  }
  return [...seen];
}

type Verdict = "PASS" | "FAIL" | "N/A";
type Row = { label: string; semantic: Verdict; visual: Verdict; reasons: string[]; notes: string[] };
const rel = (f: string) => path.relative(WEB_ROOT, f);

function check(label: string, route: string): Row {
  const pageFile = path.join(SRC, "app", route, "page.tsx");
  if (!fs.existsSync(pageFile)) {
    return { label, semantic: "FAIL", visual: "FAIL", reasons: [`no page file at ${rel(pageFile)}`], notes: [] };
  }
  const files = graph(pageFile).filter((f) => !CANONICAL_FILES.has(f));
  const reasons: string[] = [];
  const notes: string[] = [];
  let maps = 0;
  let pills = 0;
  let badges = 0;
  let canon = false;
  for (const f of files) {
    const facts = analyse(f);
    badges += facts.badgeElements;
    canon ||= facts.canonUse || facts.badgeElements > 0;
    for (const m of facts.localMaps) {
      maps++;
      reasons.push(`semantic: duplicated state-to-color mapping in ${rel(f)} ${m}`);
    }
    for (const o of facts.otherDomain) notes.push(`${rel(f)} ${o}`);
    for (const p of facts.localPills) {
      pills++;
      reasons.push(`visual: local pill instead of <StatusBadge> in ${rel(f)} ${p}`);
    }
  }
  const semantic: Verdict = maps ? "FAIL" : canon ? "PASS" : "N/A";
  const visual: Verdict = pills ? "FAIL" : badges ? "PASS" : "N/A";
  if (!reasons.length) {
    reasons.push(`semantic ${semantic}: ${canon ? "consumes status-canon / StatusBadge" : "no status consumption"}; visual ${visual}: ${badges} <StatusBadge>, no local pill`);
  }
  return { label, semantic, visual, reasons, notes };
}

test("Status pill compliance — canonical status semantics everywhere, <StatusBadge> for every pill/badge", () => {
  for (const f of [STATUS_BADGE_FILE, STATUS_CANON_FILE]) {
    assert.ok(fs.existsSync(f), `canonical status module moved — update ${rel(f)}`);
  }
  const rows = AREAS.map((a) => check(a.label, a.route));
  const lw = Math.max(...rows.map((r) => r.label.length));
  const lines = [
    "",
    "Status Pill compliance",
    `canonical semantics: ${rel(STATUS_CANON_FILE)} (presentationFor)`,
    `canonical pill/badge: ${rel(STATUS_BADGE_FILE)} (StatusBadge)`,
    "",
    `${"Area".padEnd(lw)}  Semantics  Pill/Badge`,
  ];
  for (const r of rows) {
    lines.push(`${r.label.padEnd(lw)}  ${r.semantic.padEnd(9)}  ${r.visual}`);
    for (const x of r.reasons) lines.push(`${"".padEnd(lw)}    - ${x}`);
    for (const x of r.notes) lines.push(`${"".padEnd(lw)}    ~ other domain, not judged: ${x}`);
  }
  const fails = rows.flatMap((r) => [r.semantic, r.visual]).filter((v) => v === "FAIL").length;
  lines.push("", `Summary: ${fails} FAIL cell(s) across ${rows.length} areas`, "");
  console.log(lines.join("\n"));

  const failing = rows.filter((r) => r.semantic === "FAIL" || r.visual === "FAIL");
  assert.equal(failing.length, 0, `${failing.length} area(s) diverge from the canonical status rules: ${failing.map((r) => r.label).join(", ")}`);
});
