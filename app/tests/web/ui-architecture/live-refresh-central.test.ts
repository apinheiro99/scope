// The site has ONE clock for data (src/lib/live-refresh.ts): no component may start its own data timer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "..", "..", "web", "src");
const files: string[] = [];
const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : /\.(tsx?|mjs)$/.test(n) && files.push(p); } };
walk(SRC);

// Not data refresh: a text rotator while a draft is being written, the second-by-second countdown clock, the server's own clocks.
const ALLOWED = [
  "lib/live-refresh.ts",
  "components/apply-view.tsx",
  "components/jobs/worker-card.tsx",
  "instrumentation.ts", // the queue runner's tick, on the server
  "lib/queue/runner.ts", // the running item's heartbeat, on the server
];

test("no component starts its own data timer", () => {
  const offenders = files.filter((f) => /\bsetInterval\s*\(/.test(readFileSync(f, "utf8")) && !ALLOWED.some((a) => f.endsWith(a)));
  assert.deepEqual(offenders.map((f) => f.slice(SRC.length)), [], "use subscribeLive from @/lib/live-refresh instead of setInterval");
});

test("the root layout mounts the page auto-refresh", () => {
  assert.match(readFileSync(join(SRC, "app", "layout.tsx"), "utf8"), /<AutoRefresh\s*\/>/);
});
