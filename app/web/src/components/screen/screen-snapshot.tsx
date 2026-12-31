"use client";

// Story #880 / Task #881: the ONE periodic owner of an operational screen. The screen mounts a provider; the provider
// subscribes to the site clock (lib/live-refresh.ts) once, fetches the backend snapshot single-flight, keeps the last valid
// snapshot on failure and exposes it to the components, which only render it. Inactive screens are unmounted, so they poll nothing.
import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { subscribeLive, LIVE_REFRESH_MS } from "@/lib/live-refresh";
import { fetchScreenSnapshot } from "@/lib/observability";
import { createScreenController, freshnessLabel, freshnessOf, type ScreenController, type ScreenState, type SnapshotEnvelope } from "@/lib/screen-snapshot";

type Api<V> = ScreenState<V> & {
  /** The current valid snapshot view, or null before the first one. */
  view: V | null;
  /** Re-reads now (after a user action); never installs a timer. */
  reload: () => Promise<void>;
  /** The latest state right now (after an awaited reload the hook value of this render is stale). */
  current: () => ScreenState<V>;
  setParams: (params: Record<string, unknown>) => Promise<void>;
};

const Ctx = createContext<{ controller: ScreenController<unknown> } | null>(null);

export function ScreenSnapshotProvider({ screen, params, everyMs, initial, children }: { screen: string; params?: Record<string, unknown>; everyMs?: number | (() => number); /** The server-generated first snapshot (page seed); when present the provider does not read again at mount. */ initial?: SnapshotEnvelope<unknown> | null; children: ReactNode }) {
  const initialParams = useRef(params ?? {});
  const seeded = useRef(!!initial);
  const controller = useMemo(
    () => createScreenController<unknown>({ screen, params: initialParams.current, mono: () => performance.now(), fetchSnapshot: fetchScreenSnapshot, initial }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [screen],
  );
  useEffect(() => {
    if (!seeded.current) void controller.tick();
    return subscribeLive(() => void controller.tick(), everyMs ?? LIVE_REFRESH_MS);
  }, [controller, everyMs]);
  const key = JSON.stringify(params ?? {});
  useEffect(() => { void controller.setParams(JSON.parse(key)); }, [controller, key]);
  const value = useMemo(() => ({ controller }), [controller]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useScreenSnapshot<V>(): Api<V> {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useScreenSnapshot needs a ScreenSnapshotProvider");
  const { controller } = ctx;
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState) as ScreenState<V>;
  return { ...state, view: state.snapshot?.view ?? null, reload: controller.reload, current: controller.getState as () => ScreenState<V>, setParams: controller.setParams };
}

/** "Updated 7s ago", counted on the monotonic browser timer since the last VALID snapshot; presentation only, no wall clock. */
export function ScreenFreshness({ className = "" }: { className?: string }) {
  const { receivedAtMono, error } = useScreenSnapshot<unknown>();
  const [, setBeat] = useState(0);
  // The display counts seconds locally on the site clock (a subscriber that makes no request).
  useEffect(() => subscribeLive(() => setBeat((n) => n + 1), 900), []);
  if (receivedAtMono === null) return <span className={`text-xs text-dash-muted ${className}`} data-testid="screen-freshness" data-freshness="loading">{error ? "Not updated yet" : "Loading…"}</span>;
  const elapsed = performance.now() - receivedAtMono;
  const level = freshnessOf(elapsed, LIVE_REFRESH_MS);
  const tone = level === "fresh" ? "text-dash-muted" : level === "delayed" ? "text-dash-warn" : "text-dash-error";
  return (
    <span className={`text-xs ${tone} ${className}`} data-testid="screen-freshness" data-freshness={level} title={error ?? undefined}>
      {freshnessLabel(elapsed)}
      {level === "delayed" && " · delayed"}
      {level === "stale" && " · stale"}
    </span>
  );
}
