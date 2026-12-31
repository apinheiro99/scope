// The resume screen saves at every pause: scores are recalculated once, when the edits stop.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { afterQuiet } from "../../src/resume-match/background-run.ts";

test("a burst of edits asks for one recalculation, after the last one", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let runs = 0;
  const request = afterQuiet(() => { runs += 1; }, 1000);
  request();
  mock.timers.tick(900);
  request();
  mock.timers.tick(900);
  assert.equal(runs, 0);
  mock.timers.tick(100);
  assert.equal(runs, 1);
  mock.timers.reset();
});
