import test from "node:test";
import assert from "node:assert/strict";
import { classifyProbe, probeOf } from "../src/liveness/posting-probe.ts";

test("only a definite gone answer expires a posting", () => {
  assert.equal(classifyProbe("status", 404, null), "expired");
  assert.equal(classifyProbe("status", 403, null), "undetermined");
  assert.equal(classifyProbe("oracle", 200, { items: [] }), "undetermined");
  assert.equal(classifyProbe("oracle", 200, { items: [{}] }), "live");
  assert.equal(probeOf("https://www.linkedin.com/jobs/view/1"), null);
});
