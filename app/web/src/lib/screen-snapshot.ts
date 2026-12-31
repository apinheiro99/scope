// src/lib/screen-snapshot.ts — Story #880 / Task #881: the web side of the screen snapshot contract.
//
// The backend composes ONE snapshot per operational screen (GET /screens/:screen); this controller only fetches it. Rules:
//  - periodic ticks are single-flight: a tick that arrives while the request is still running is skipped, never queued;
//  - a valid snapshot atomically replaces the previous one; a failed refresh keeps the last valid snapshot (the error is
//    shown separately as degradation) and never blanks the screen;
//  - freshness is relative and monotonic (performance.now()-style elapsed time since the last valid snapshot arrived), used
//    for presentation only: browser wall clock / timezone is never operational evidence (ADR-0084).
import type { ObservabilityResult } from "./observability.ts";

/** Mirror of src/observability-api/screen-snapshot.ts (the web cannot import src/). */
export type SnapshotEnvelope<V> = {
  screen: string;
  generatedAt: string;
  startedAt: string;
  durationMs: number;
  threshold: "normal" | "degraded" | "warning";
  view: V;
};

/** A section of a snapshot: the same ok / no_data envelope the read routes answer. */
export type Section<T> = { status: "ok"; data: T } | { status: "no_data"; reason: string };
export const sectionResult = <T>(s: Section<T>): ObservabilityResult<T> => (s.status === "ok" ? { state: "ok", data: s.data } : { state: "no_data", reason: s.reason });

export type FetchSnapshot<V> = (screen: string, params: Record<string, unknown>) => Promise<ObservabilityResult<SnapshotEnvelope<V>>>;

export type ScreenState<V> = {
  snapshot: SnapshotEnvelope<V> | null;
  /** Monotonic timestamp (ms) when the last valid snapshot arrived; null before the first one. */
  receivedAtMono: number | null;
  /** Why the latest refresh failed; the last valid snapshot, if any, is still in `snapshot`. */
  error: string | null;
  /** True until the first snapshot or the first failure. */
  loading: boolean;
};

export type Freshness = "fresh" | "delayed" | "stale";

/** Fresh through one cadence, delayed (degraded) after one, stale (warning) after two. */
export function freshnessOf(elapsedMs: number, cadenceMs: number): Freshness {
  if (elapsedMs > cadenceMs * 2) return "stale";
  if (elapsedMs > cadenceMs) return "delayed";
  return "fresh";
}

/** "Updated 7s ago" / "Updated 2m 5s ago" from a monotonic elapsed time. */
export function freshnessLabel(elapsedMs: number): string {
  const s = Math.max(0, Math.floor(elapsedMs / 1000));
  if (s < 60) return `Updated ${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `Updated ${m}m ${s % 60}s ago`;
  return `Updated ${Math.floor(m / 60)}h ${m % 60}m ago`;
}

export type ScreenController<V> = {
  getState(): ScreenState<V>;
  subscribe(listener: () => void): () => void;
  /** Periodic tick: skipped while a request is in flight. Returns whether a request was sent. */
  tick(): Promise<boolean>;
  /** After a user action or a view-parameter change: loads now; if one is already running, exactly one reload follows it. */
  reload(): Promise<void>;
  setParams(params: Record<string, unknown>): Promise<void>;
};

export function createScreenController<V>(opts: { screen: string; fetchSnapshot: FetchSnapshot<V>; mono: () => number; params?: Record<string, unknown>; /** A snapshot the server already generated for the first frame (the same backend generation, not a second read). */ initial?: SnapshotEnvelope<V> | null }): ScreenController<V> {
  let state: ScreenState<V> = opts.initial ? { snapshot: opts.initial, receivedAtMono: opts.mono(), error: null, loading: false } : { snapshot: null, receivedAtMono: null, error: null, loading: true };
  let params = opts.params ?? {};
  let inFlight = false;
  let queued = false;
  const listeners = new Set<() => void>();
  const set = (next: ScreenState<V>) => { state = next; for (const l of listeners) l(); };

  // Bumped whenever the view parameters change: a response that started under an older generation is obsolete (Issue #914).
  let generation = 0;

  async function run(): Promise<void> {
    // A loop, not recursion: the queued flag is cleared before each follow-up, so a burst of reloads/param changes during one
    // request yields exactly one follow-up (with the newest params), whether the request succeeded, errored or was rejected.
    do {
      queued = false;
      inFlight = true;
      const started = generation;
      try {
        const r = await opts.fetchSnapshot(opts.screen, params);
        if (started === generation) {
          if (r.state === "ok") set({ snapshot: r.data, receivedAtMono: opts.mono(), error: null, loading: false });
          else set({ ...state, error: r.state === "unreachable" ? `observability API unreachable — ${r.reason}` : r.reason, loading: false });
        }
      } catch (e) {
        // A rejected fetch degrades like an explicit error: the last valid snapshot stays, loading ends.
        if (started === generation) set({ ...state, error: `snapshot request failed — ${e instanceof Error ? e.message : String(e)}`, loading: false });
      } finally {
        inFlight = false;
      }
    } while (queued);
  }

  return {
    getState: () => state,
    subscribe(l) { listeners.add(l); return () => { listeners.delete(l); }; },
    async tick() {
      if (inFlight) return false;
      await run();
      return true;
    },
    async reload() {
      if (inFlight) { queued = true; return; }
      await run();
    },
    async setParams(next) {
      if (JSON.stringify(next) === JSON.stringify(params)) return;
      params = next;
      generation++;
      if (inFlight) { queued = true; return; }
      await run();
    },
  };
}
