// screen-snapshot.ts — Story #880 / Task #881: the backend owns one coherent snapshot per operational screen.
//
// A screen builder (screens/*.ts) composes the canonical readers of ONE screen at one generation boundary; this module times
// the build, classifies it against the site refresh cadence and writes ONE structured line (screen, outcome, durationMs,
// generation start, threshold). It is not a monitoring subsystem: the line goes through the existing API logger and shows
// up in the existing Logs tail. A failed build is explicit (no partial success): the caller answers an error and the
// browser keeps its last valid snapshot.
import { systemTimestamp } from "../system-time.ts";
import { logApiEvent } from "./logging.ts";

/** The site refresh cadence (web/src/lib/live-refresh.ts LIVE_REFRESH_MS). The web cannot import src/, a test guards the two stay equal. */
export const SNAPSHOT_CADENCE_MS = 15_000;

export type SnapshotThreshold = "normal" | "degraded" | "warning";

/** Above one cadence a build is degraded; above two it is warning-level evidence. */
export function classifySnapshotDuration(durationMs: number, cadenceMs = SNAPSHOT_CADENCE_MS): SnapshotThreshold {
  if (durationMs > cadenceMs * 2) return "warning";
  if (durationMs > cadenceMs) return "degraded";
  return "normal";
}

export type SnapshotEnvelope<T> = {
  screen: string;
  /** Server clock with its real offset (ADR-0084): the instant this snapshot was composed. */
  generatedAt: string;
  startedAt: string;
  durationMs: number;
  threshold: SnapshotThreshold;
  view: T;
};

export type SnapshotClock = { nowMs: () => number; stamp: (ms: number) => string };
const REAL_CLOCK: SnapshotClock = { nowMs: () => Date.now(), stamp: (ms) => systemTimestamp(ms) };

export class SnapshotBuildError extends Error {
  readonly screen: string;
  readonly durationMs: number;
  constructor(screen: string, message: string, durationMs: number) {
    super(message);
    this.name = "SnapshotBuildError";
    this.screen = screen;
    this.durationMs = durationMs;
  }
}

export type SnapshotLogger = typeof logApiEvent;

/**
 * Runs `build` once, times it and logs the outcome. Resolves the envelope or throws SnapshotBuildError (also logged).
 * `clock` and `log` are injectable so the thresholds are tested without sleeping.
 */
export async function runScreenSnapshot<T>(
  screen: string,
  build: () => Promise<T>,
  deps: { clock?: SnapshotClock; log?: SnapshotLogger } = {},
): Promise<SnapshotEnvelope<T>> {
  const clock = deps.clock ?? REAL_CLOCK;
  const log = deps.log ?? logApiEvent;
  const t0 = clock.nowMs();
  const startedAt = clock.stamp(t0);
  let view: T;
  try {
    view = await build();
  } catch (err) {
    const durationMs = Math.max(0, clock.nowMs() - t0);
    const threshold = classifySnapshotDuration(durationMs);
    log("screen.snapshot", "ERROR", `snapshot ${screen} failed in ${durationMs}ms`, {
      status: "failed",
      error: err,
      metadata: { screen, outcome: "failed", durationMs, startedAt, threshold, cadenceMs: SNAPSHOT_CADENCE_MS },
    });
    throw new SnapshotBuildError(screen, err instanceof Error ? err.message : String(err), durationMs);
  }
  const t1 = clock.nowMs();
  const durationMs = Math.max(0, t1 - t0);
  const threshold = classifySnapshotDuration(durationMs);
  log("screen.snapshot", threshold === "warning" ? "WARN" : threshold === "degraded" ? "INFO" : "DEBUG", `snapshot ${screen} ${threshold} in ${durationMs}ms`, {
    status: "completed",
    metadata: { screen, outcome: "ok", durationMs, startedAt, threshold, cadenceMs: SNAPSHOT_CADENCE_MS },
  });
  return { screen, generatedAt: clock.stamp(t1), startedAt, durationMs, threshold, view };
}
