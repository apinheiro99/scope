import { test } from "node:test";
import assert from "node:assert/strict";
import { boardRefOf, listedIds } from "../src/liveness/board-diff.ts";

test("recognizes board postings and ignores custom domains", () => {
  assert.deepEqual(boardRefOf("https://job-boards.greenhouse.io/affirm/jobs/8208580003"), { ats: "greenhouse", board: "affirm", jobId: "8208580003" });
  assert.equal(boardRefOf("https://cribl.io/job-detail/?gh_jid=6143413004"), null);
});

test("an empty or malformed board proves nothing", () => {
  assert.equal(listedIds("greenhouse", { jobs: [] }), null);
  assert.equal(listedIds("lever", { ok: false }), null);
  assert.deepEqual(listedIds("ashby", { jobs: [{ id: "a" }] }), new Set(["a"]));
});
