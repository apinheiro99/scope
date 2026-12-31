// scripts/sync-operational-mirror.ts — Story #880 / Task #881: the operational rules (health issues, monitored systems, scheduler
// status, next action, schedule/time formatting) are OWNED by src/lib/operational/. web/ is a separate package that cannot import
// src/, so it keeps a generated, byte-for-byte mirror for rendering. Never edit the mirror: edit the owner, then run this script.
// A test (tests/web/ui-architecture/operational-owner.test.ts) fails when the mirror drifts or when src/ imports from web/src.
import fs from "node:fs";
import path from "node:path";

export const OPERATIONAL_FILES = ["health-issues", "operations-overview", "dashboard-status", "monitored-systems", "schedule-model", "format-time", "system-clock", "observability-result", "page-controls"] as const;
const ROOT = path.resolve(import.meta.dirname, "..");
export const mirrorHeader = (name: string) => `// GENERATED MIRROR of src/lib/operational/${name}.ts — do not edit here; the backend owns this rule (npm: node scripts/sync-operational-mirror.ts).\n`;
export const mirrorOf = (name: string) => mirrorHeader(name) + fs.readFileSync(path.join(ROOT, "src", "lib", "operational", `${name}.ts`), "utf8");

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  for (const n of OPERATIONAL_FILES) fs.writeFileSync(path.join(ROOT, "web", "src", "lib", `${n}.ts`), mirrorOf(n));
  console.log(`mirrored ${OPERATIONAL_FILES.length} files to web/src/lib`);
}
