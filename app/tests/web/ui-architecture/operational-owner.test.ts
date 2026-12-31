// Story #880 / Task #881 (GPT audit blocker A): the operational rules (health issues, monitored systems, scheduler status, next
// action, schedule/time formatting) are owned by the backend package (src/lib/operational/). web/ renders; it only keeps a
// generated mirror because it cannot import src/. This guard fails if src/ depends on web/src again, if the mirror drifts, or if
// someone hand-edits a mirror.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { OPERATIONAL_FILES, mirrorOf } from "../../../scripts/sync-operational-mirror.ts";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));

test("no production code under src/ imports web/src (the dependency points from web to the backend owner, never back)", () => {
  const offenders = walk(path.join(ROOT, "src")).filter((f) => /from\s+["'][^"']*web\/src\//.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(ROOT, f));
  // origin-guard is a pre-existing, rule-free request guard shared with the web proxy; it is not an operational rule.
  const guarded = [path.join("src", "browser", "server.ts"), path.join("src", "observability-api", "server.ts")];
  assert.deepEqual(offenders.sort(), guarded);
  for (const file of guarded) {
    const server = fs.readFileSync(path.join(ROOT, file), "utf8");
    assert.deepEqual([...server.matchAll(/from\s+["'][^"']*web\/src\/([^"']+)["']/g)].map((m) => m[1]), ["lib/origin-guard.ts"]);
  }
});

test("the operational rules live under src/lib/operational and web keeps only a generated mirror", () => {
  for (const n of OPERATIONAL_FILES) {
    assert.ok(fs.existsSync(path.join(ROOT, "src", "lib", "operational", `${n}.ts`)), `${n} is owned by the backend`);
    const mirror = fs.readFileSync(path.join(ROOT, "web", "src", "lib", `${n}.ts`), "utf8");
    assert.match(mirror, /^\/\/ GENERATED MIRROR of src\/lib\/operational\//, `${n} mirror is marked generated`);
    assert.equal(mirror, mirrorOf(n), `${n} mirror equals its owner (run: node scripts/sync-operational-mirror.ts)`);
  }
});

test("the snapshot builder takes the rules from the backend owner", () => {
  const builder = fs.readFileSync(path.join(ROOT, "src", "observability-api", "screens", "index.ts"), "utf8");
  assert.match(builder, /lib\/operational\/health-issues\.ts/);
  assert.match(builder, /lib\/operational\/dashboard-status\.ts/);
  assert.doesNotMatch(builder, /web\/src\//);
});
