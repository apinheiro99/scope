// Every CLI with a documented headless invocation must be selectable in the web UI.
//
// This guards drift between the canonical supported-CLI table and the Web worker registry.
// clis.ts is read as source text so the contract stays build-independent.
//
// Run:  node --test tests/source-contracts/clis-coverage.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "web");
const CLIS_TS = join(WEB, "src", "lib", "clis.ts");
const SUPPORTED_MD = join(WEB, "..", "docs", "ARCHITECTURE.md");

/** Binaries KNOWN can spawn. */
function knownBins(src) {
  return new Set([...src.matchAll(/bin:\s*"([^"]+)"/g)].map((m) => m[1]));
}

/** Binaries docs/ARCHITECTURE.md promises work headlessly. A CLI documented
 *  is expected to be present in KNOWN because the web drives workers headlessly. */
function documentedHeadlessBins(md) {
  return new Set([...md.matchAll(/Headless\/Batch:\s*`([A-Za-z0-9_-]+)/g)].map((m) => m[1]));
}

const src = readFileSync(CLIS_TS, "utf8");
const md = readFileSync(SUPPORTED_MD, "utf8");

test("the fixtures this guard reads still look like themselves", () => {
  // If either file is refactored past these regexes, the checks below would
  // pass vacuously over empty sets. Fail loudly instead.
  assert.ok(knownBins(src).size >= 3, "KNOWN parsed as near-empty — has clis.ts changed shape?");
  assert.ok(documentedHeadlessBins(md).size >= 3, "no headless rows parsed — has the docs table changed shape?");
});

test("every documented headless CLI is selectable in the web UI", () => {
  const known = knownBins(src);
  const missing = [...documentedHeadlessBins(md)].filter((bin) => !known.has(bin));
  assert.deepEqual(missing, [], `documented headless but absent from KNOWN in clis.ts: ${missing.join(", ")}`);
});

test("no CLI is listed twice", () => {
  const ids = [...src.matchAll(/id:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, `duplicate id in KNOWN: ${ids.join(", ")}`);
});
