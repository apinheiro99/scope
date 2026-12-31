import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildShards, childPipeline, joinFailures, joinTimings, runShard, shardCount } from "../ci/test-split.mjs";

const items = ["a", "b", "c", "d"];
const config = { default: { tags: ["x"] }, groups: { unit: { job: {} } } };

test("without a measured time everything runs on one shard", () => {
  assert.equal(shardCount(undefined), 1);
  assert.deepEqual(buildShards(items, [], 1), [items]);
});

test("the wall time of the last run decides the shards", () => {
  assert.equal(shardCount(50_000), 1);
  assert.equal(shardCount(200_000), 3);
  assert.equal(shardCount(10_000_000), 16);
});

test("item times only balance the shards, longest first, and every item runs once", () => {
  const times = [{ path: "a", duration_ms: 100 }, { path: "b", duration_ms: 40 }, { path: "c", duration_ms: 40 }];
  assert.deepEqual(buildShards(items, times, 3), [["a"], ["b", "d"], ["c"]]);
});

test("a reused validation runs no test and republishes the timings", () => {
  assert.equal(childPipeline(config, { unit: 2 }, false)["Tests: unit"].parallel, 2);
  const reused = childPipeline(config, { unit: 1 }, true);
  assert.equal(reused["Tests: unit"], undefined);
  assert.ok(reused["test-history"]);
});

test("a failing item fails the shard and is still timed", async () => {
  const group = { command: (code) => ({ cmd: process.execPath, args: ["-e", `console.log("said ${code}"); process.exit(${code})`] }) };
  const result = await runShard(group, ["0", "1"]);
  assert.equal(result.failed, true);
  assert.equal(result.tests.length, 2);
  assert.match(result.failures, /^== 1 FAILED \(1\)\nsaid 1/);
  assert.doesNotMatch(result.failures, /said 0/, "only the failures are kept");
});

function inJobFolder(files, check) {
  const before = process.cwd();
  process.chdir(mkdtempSync(path.join(tmpdir(), "test-split-")));
  try {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    }
    check();
  } finally {
    process.chdir(before);
  }
}
const timings = (file, ms) => ({ tests: [{ path: file, duration_ms: ms }], wall_ms: { unit: ms } });

test("the timings are recorded and the failures joined when a shard fails too", () => {
  assert.equal(childPipeline(config, { unit: 2 }, false)["test-history"].when, "always");
  inJobFolder({ "ci-summary/failures-unit-2.txt": "== b FAILED (1)\n", "ci-summary/failures-unit-1.txt": "== a FAILED (1)\n" }, () => {
    assert.equal(joinFailures(), "== a FAILED (1)\n\n== b FAILED (1)\n");
  });
});

test("complete shards replace the history", () => {
  inJobFolder({
    "ci-plan/history.json": timings("gone", 900),
    "ci-results/durations-unit-1-of-2.json": timings("a", 100),
    "ci-results/durations-unit-2-of-2.json": timings("b", 50),
  }, () => assert.deepEqual(joinTimings(), { tests: [{ path: "a", duration_ms: 100 }, { path: "b", duration_ms: 50 }], wall_ms: { unit: 150 } }));
});

test("a shard that reported nothing keeps its last timings and the last wall time of the group", () => {
  inJobFolder({
    "ci-plan/history.json": timings("b", 900),
    "ci-results/durations-unit-1-of-2.json": timings("a", 100),
  }, () => assert.deepEqual(joinTimings(), { tests: [{ path: "a", duration_ms: 100 }, { path: "b", duration_ms: 900 }], wall_ms: { unit: 900 } }));
});
