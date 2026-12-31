// Run: node --test tests/web/lib/onboarding-observability.test.ts
// Task #728 (Story #719): the pure client contract for the canonical Onboarding Observability read models.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  alertsPath, createLatest, currentCursor, describeMetric, eventsPath, formatMetricNumber, firstPage, formatEt, lanesPath, nextPage, pageNumber, prevPage,
  resolvePreset, segmentTotals, seriesPath, summaryPath, type RangeParams,
} from "../../../web/src/lib/onboarding-observability.ts";

const R: RangeParams = { fromIso: "2026-10-24T12:00:00.000Z", toIso: "2026-10-24T18:00:00.000Z", granularity: "hour" };

test("summary/series/lanes/alerts send explicit UTC from/to and the chosen granularity", () => {
  for (const path of [summaryPath(R), seriesPath(R, { metric: "dequeued" }), lanesPath(R), alertsPath(R)]) {
    const q = new URL(path, "http://x").searchParams;
    assert.equal(q.get("from"), R.fromIso);
    assert.equal(q.get("to"), R.toIso);
    assert.equal(q.get("granularity"), "hour");
  }
  assert.ok(summaryPath(R).startsWith("/onboarding/observability/summary?"));
});

test("series: metric/group/lane combinations mirror the backend vocabulary", () => {
  const q = (p: string) => new URL(p, "http://x").searchParams;
  assert.equal(q(seriesPath(R, { metric: "dequeued", group: "execution" })).get("group"), "execution");
  assert.equal(q(seriesPath(R, { metric: "results", lane: "lever" })).get("lane"), "lever");
  assert.throws(() => seriesPath(R, { metric: "results" }), /metric must be one of/);          // lane-only metric without a lane
  assert.throws(() => seriesPath(R, { metric: "dequeued", lane: "lever" }), /lane series/);     // global metric on a lane series
  assert.throws(() => seriesPath(R, { metric: "errors", group: "execution" }), /group does not apply/);
  assert.throws(() => seriesPath(R, { metric: "results", lane: "lever", group: "execution" }), /group does not apply to a lane series/);
  assert.throws(() => seriesPath(R, { metric: "dequeued", group: "bogus" }), /group must be one of/);
});

test("bad ranges are rejected before any request is sent", () => {
  assert.throws(() => summaryPath({ ...R, fromIso: "2026-10-24T12:00:00" }), /UTC ISO/);          // no Z
  assert.throws(() => summaryPath({ ...R, toIso: R.fromIso }), /after from/);
  assert.throws(() => summaryPath({ ...R, toIso: "2028-10-24T18:00:00.000Z" }), /366 days/);
  assert.throws(() => summaryPath({ ...R, granularity: "week" as never }), /granularity/);
});

test("live events use the bounded diagnostic endpoint and pass canonical filters", () => {
  const p = eventsPath({ lane: "linkedin.com", postingId: 42, workerClass: "execution", event: "retry.item", sinceMinutes: 30, limit: 100 });
  const q = new URL(p, "http://x").searchParams;
  assert.equal(new URL(p, "http://x").pathname, "/onboarding/events");
  assert.equal(q.get("lane"), "linkedin.com");
  assert.equal(q.get("postingId"), "42");
  assert.equal(q.get("workerClass"), "execution");
  assert.equal(q.get("event"), "retry.item");
  assert.equal(q.get("sinceMinutes"), "30");
  assert.equal(q.get("limit"), "100");
  assert.throws(() => eventsPath({ limit: 501 }), /event limit/);
  assert.throws(() => eventsPath({ sinceMinutes: 0 }), /sinceMinutes/);
});

test("lanes/alerts: limit is bounded 1..100, filters validated, cursor passed through", () => {
  assert.equal(new URL(lanesPath(R, { limit: 10, cursor: "abc" }), "http://x").searchParams.get("cursor"), "abc");
  assert.throws(() => lanesPath(R, { limit: 0 }), /limit/);
  assert.throws(() => alertsPath(R, { limit: 101 }), /limit/);
  assert.throws(() => alertsPath(R, { status: "red" }), /status/);
  assert.throws(() => alertsPath(R, { severity: "info" }), /severity/);
  assert.equal(new URL(alertsPath(R, { status: "firing", severity: "critical" }), "http://x").searchParams.get("severity"), "critical");
});

test("presets resolve to explicit UTC instants (ET is presentation only)", () => {
  const r = resolvePreset("6h", Date.parse("2026-10-24T20:30:45.123Z"), "native");
  assert.equal(r.toIso, "2026-10-24T20:30:00.000Z");
  assert.equal(r.fromIso, "2026-10-24T14:30:00.000Z");
  assert.match(formatEt("2026-10-24T20:30:00.000Z"), /16:30:00/);   // EDT = UTC-4 on that date
  assert.match(formatEt("2026-10-24T20:30:00.000Z"), /EDT/);
  assert.match(formatEt("2026-12-24T20:30:00.000Z"), /15:30:00/);   // EST = UTC-5
});

test("metric truth: observed zero, null/unavailable and values are three different things", () => {
  assert.equal(describeMetric({ value: 0, unit: "items" }).kind, "observed_zero");
  const na = describeMetric({ value: null, unit: "items", unavailable: "not_observed" });
  assert.deepEqual(na, { kind: "unavailable", reason: "not_observed", unit: "items" });
  assert.equal(describeMetric({ value: null, unit: "ratio" }).kind, "unavailable");
  assert.equal(describeMetric(undefined).kind, "unavailable");
  const v = describeMetric({ value: 0.25, unit: "ratio", numerator: 1, denominator: 4 });
  assert.deepEqual(v, { kind: "value", text: "0.25", unit: "ratio", fraction: "1 / 4" });
});

test("numeric presentation: float artifacts are rounded for display only; zero, units, fractions and the raw value are preserved (Task #860)", () => {
  const raw = { value: 395607.89999999997, unit: "slot_seconds" };
  const before = JSON.stringify(raw);
  const v = describeMetric(raw);
  assert.deepEqual(v, { kind: "value", text: "395607.9", unit: "slot_seconds" });
  assert.equal(JSON.stringify(raw), before, "the canonical MetricValue is never mutated");
  assert.equal(raw.value, 395607.89999999997);
  assert.equal(formatMetricNumber(395607), "395607", "integers stay integer-looking");
  assert.equal(formatMetricNumber(12), "12");
  assert.equal(formatMetricNumber(12.5), "12.5", "exact decimals are not padded");
  assert.equal(formatMetricNumber(0.6116722278195551), "0.612");
  assert.equal(formatMetricNumber(0.0042), "0.0042", "a small rate stays visibly non-zero");
  assert.notEqual(formatMetricNumber(0.0000123), "0");
  assert.equal(formatMetricNumber(1234.5678), "1234.6");
  assert.equal(formatMetricNumber(58.3333333), "58.33");
  assert.equal(formatMetricNumber(-0.5), "-0.5");
  assert.deepEqual(describeMetric({ value: 0, unit: "items" }), { kind: "observed_zero", text: "0", unit: "items" });
  assert.deepEqual(describeMetric({ value: null, unit: "items", unavailable: "not_observed" }), { kind: "unavailable", reason: "not_observed", unit: "items" });
  const f = describeMetric({ value: 0.6116722278195551, unit: "ratio", numerator: 958014.4999999993, denominator: 1566222 });
  assert.deepEqual(f, { kind: "value", text: "0.612", unit: "ratio", fraction: "958014.5 / 1566222" });
  assert.equal(describeMetric({ value: 0.25, unit: "ratio", numerator: 1, denominator: 4 }).fraction, "1 / 4", "integer evidence is shown exactly");
});

test("negative regression: a gap (null) is never rendered as zero", () => {
  const gap = describeMetric({ value: null, unit: "items", unavailable: "not_observed" });
  assert.notEqual(gap.kind, "observed_zero");
  assert.notEqual(gap.kind, "value");
  assert.ok(!("text" in gap), "an unavailable metric must carry no numeric text");
});

test("coverage totals keep observed / gap / not_retained / no_matching_rows separate", () => {
  const t = segmentTotals([
    { fromUtc: "2026-10-24T12:00:00.000Z", toUtc: "2026-10-24T13:00:00.000Z", state: "observed", granularitySeconds: 60 },
    { fromUtc: "2026-10-24T13:00:00.000Z", toUtc: "2026-10-24T13:30:00.000Z", state: "gap", granularitySeconds: null },
    { fromUtc: "2026-10-24T13:30:00.000Z", toUtc: "2026-10-24T14:00:00.000Z", state: "not_retained", granularitySeconds: null },
    { fromUtc: "2026-10-24T14:00:00.000Z", toUtc: "2026-10-24T14:10:00.000Z", state: "no_matching_rows", granularitySeconds: null, reason: "lane_not_itemized" },
  ]);
  assert.deepEqual(t, { observed: 3600, gap: 1800, not_retained: 1800, no_matching_rows: 600 });
});

test("negative regression: a stale response cannot overwrite a newer range", () => {
  const latest = createLatest();
  const slow = latest.begin();           // request for the old range
  const fast = latest.begin();           // user changed the range; newer request
  assert.equal(latest.isCurrent(fast), true);
  assert.equal(latest.isCurrent(slow), false, "the older response must be discarded");
});

test("cursor paging uses the backend cursor and resets with a fresh stack", () => {
  let s = firstPage();
  assert.equal(currentCursor(s), undefined);
  s = nextPage(s, "c2");
  s = nextPage(s, "c3");
  assert.equal(pageNumber(s), 3);
  assert.equal(currentCursor(s), "c3");
  assert.equal(currentCursor(prevPage(s)), "c2");
  assert.equal(nextPage(s, null), s, "no nextCursor means no next page");
  assert.equal(prevPage(firstPage()).cursors.length, 1);
  assert.equal(pageNumber(firstPage()), 1);   // a filter/range change starts from firstPage()
});
