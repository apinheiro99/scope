// The owner does not want "free" labels on the panel (2026-12-27). "Free" in the sense of
// available worker capacity is a measure, not a price, and stays.
import test from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../../web/src/", import.meta.url));
const PRICE = /\bfree\b(?! (slots?|capacity)\b)/i;
const COMMENT = /\/\*[\s\S]*?\*\/|(?<![:\w"'`])\/\/.*$/gm;

test("no panel text calls anything free", () => {
  const files = globSync(["components/**/*.tsx", "app/**/*.tsx", "lib/explore-cost.ts"], { cwd: src });
  assert.ok(files.length > 50);
  const hits = files.flatMap((file) =>
    readFileSync(src + file, "utf8")
      .replace(COMMENT, "")
      .split("\n")
      .filter((line) => PRICE.test(line) && !/a free slot|-free\b/.test(line))
      .map((line) => `${file}: ${line.trim()}`),
  );
  assert.deepEqual(hits, []);
});
