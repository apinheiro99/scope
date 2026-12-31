// Every score is shown as a percentage and every posting date is counted in calendar days.
import assert from "node:assert/strict";
import { test } from "node:test";
import { postedLabel, scorePercent } from "../../web/src/lib/format.ts";

test("a score out of five is shown as a percentage", () => {
  assert.equal(scorePercent("4.1/5"), "82%");
  assert.equal(scorePercent(3.5), "70%");
  assert.equal(scorePercent("5"), "100%");
  assert.equal(scorePercent("B+"), "B+");
  assert.equal(scorePercent(""), "");
  assert.equal(scorePercent(null), "");
});

test("a posting date says the day and how old it is, by calendar day", () => {
  const now = new Date("2026-12-27T23:00:00Z");
  assert.equal(postedLabel("2026-12-27", now), "today · Dec 27");
  assert.equal(postedLabel("2026-12-26", now), "1d ago · Dec 26");
  assert.equal(postedLabel("2026-12-20", now), "7d ago · Dec 20");
  assert.equal(postedLabel("", now), "");
});
