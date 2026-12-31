import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeLogLine } from "../src/logger.ts";
import { OnboardingEventsQueryError, readOnboardingEvents } from "../src/onboarding-events-read.ts";

test("onboarding event reader merges canonical trace + retrieval logs and filters by lane/posting", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "scope-onboarding-events-"));
  const prior = process.env.SCOPE_LOG_DIR;
  process.env.SCOPE_LOG_DIR = dir;
  try {
    const now = new Date();
    writeLogLine({
      component: "onboarding-trace", runId: "onboarding-a", level: "INFO", date: now,
      event: "trace.item.dequeued", status: "info",
      metadata: { passId: "pass-1", worker: "onboarding-a-execution-w1", workerClass: "execution", lane: "linkedin.com", postingId: 42 },
    });
    writeLogLine({
      component: "retrieval-retry-task", runId: "retrieval-42", level: "WARN", date: now,
      event: "retry.item.throttled", status: "info",
      metadata: { mode: "execution", provider: "linkedin.com", postingId: 42, leaseOwner: "onboarding-a-execution-w1", reason: "http_429", httpStatus: 429, retryAfterSeconds: null, nextRetryAt: new Date(now.getTime() + 60_000).toISOString() },
    });
    writeLogLine({
      component: "retrieval-retry-task", runId: "retrieval-other", level: "INFO", date: now,
      event: "retry.item.verified", status: "info",
      metadata: { mode: "execution", provider: "example.com", postingId: 99 },
    });

    const all = readOnboardingEvents({ lane: "linkedin.com", postingId: 42, sinceMinutes: 5, limit: 20 });
    assert.equal(all.events.length, 2);
    assert.deepEqual(new Set(all.events.map((e) => e.event)), new Set(["trace.item.dequeued", "retry.item.throttled"]));
    const throttle = all.events.find((e) => e.event === "retry.item.throttled")!;
    assert.equal(throttle.workerClass, "execution");
    assert.equal(throttle.httpStatus, 429);
    assert.equal(throttle.reason, "http_429");
    assert.equal(throttle.lane, "linkedin.com");
    assert.equal(throttle.postingId, 42);
    assert.equal(throttle.workerId, "onboarding-a-execution-w1");

    writeLogLine({
      component: "onboarding-trace", runId: "onboarding-a", level: "INFO", date: now,
      event: "trace.worker.waiting", status: "info",
      metadata: { worker: "onboarding-a-discovery-w2", class: "discovery", reason: "queue_empty_work_in_flight" },
    });

    const prefix = readOnboardingEvents({ event: "trace.item", workerClass: "execution", sinceMinutes: 5 });
    assert.equal(prefix.events.length, 1);
    assert.equal(prefix.events[0]!.workerId, "onboarding-a-execution-w1");
    const waiting = readOnboardingEvents({ event: "trace.worker", workerClass: "discovery", sinceMinutes: 5 });
    assert.equal(waiting.events.length, 1);
    assert.equal(waiting.events[0]!.workerId, "onboarding-a-discovery-w2");
  } finally {
    if (prior === undefined) delete process.env.SCOPE_LOG_DIR; else process.env.SCOPE_LOG_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("onboarding event reader rejects unbounded/invalid filters", () => {
  assert.throws(() => readOnboardingEvents({ limit: 501 }), OnboardingEventsQueryError);
  assert.throws(() => readOnboardingEvents({ sinceMinutes: 0 }), OnboardingEventsQueryError);
  assert.throws(() => readOnboardingEvents({ workerClass: "global" }), OnboardingEventsQueryError);
  assert.throws(() => readOnboardingEvents({ postingId: -1 }), OnboardingEventsQueryError);
});
