import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const roots = ["src", "lib", "scripts", "db", "deploy", "tests", "docs", "modes", "config", "providers"].map((name) => join(ROOT, name));
const retiredEngine = ["sq", "lite"].join("");
const retiredFile = ["scope", ".db"].join("");
const forbidden = [
  retiredEngine,
  retiredFile,
  ["Database", "Sync"].join(""),
  ["node:", retiredEngine].join(""),
];

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) out.push(...files(path));
    else if (/\.(?:ts|tsx|mjs|js|json|sql|yml|yaml|md)$/.test(name)) out.push(path);
  }
  return out;
}

test("runtime tree contains only the PostgreSQL persistence architecture", () => {
  const violations: string[] = [];
  for (const path of roots.flatMap(files)) {
    const body = readFileSync(path, "utf8").toLowerCase();
    for (const token of forbidden) {
      if (body.includes(token.toLowerCase())) {
        violations.push(`${relative(ROOT, path)} contains retired persistence token`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
