// src/lib/live-refresh.ts — the ONE clock that keeps the site current (PO rule: no timer per component).
//
// Every piece of the site that must stay up to date subscribes here; nothing else may call setInterval for data. One
// interval runs for the whole app, only while somebody is subscribed and the tab is visible; a subscriber says how often it
// wants to run (default LIVE_REFRESH_MS) and the clock calls it when that time has passed. When the tab becomes visible
// again every subscriber runs at once. A subscriber that is already running is never called a second time.

/** The one default cadence of the site. Change it here and everything follows. */
export const LIVE_REFRESH_MS = 15_000;

type Subscriber = { run: () => void | Promise<void>; everyMs: number | (() => number); last: number; busy: boolean };

const subscribers = new Set<Subscriber>();
let timer: ReturnType<typeof setInterval> | null = null;
const TICK_MS = 1000;

const due = (s: Subscriber, now: number) => now - s.last >= (typeof s.everyMs === "function" ? s.everyMs() : s.everyMs);

async function fire(s: Subscriber, now: number) {
  if (s.busy) return;
  s.busy = true;
  s.last = now;
  try {
    await s.run();
  } finally {
    s.busy = false;
  }
}

function tick(force = false) {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
  const now = Date.now();
  for (const s of subscribers) if (force || due(s, now)) void fire(s, now);
}

function onVisible() {
  if (document.visibilityState === "visible") tick(true);
}

/**
 * Runs `run` every `everyMs` (default LIVE_REFRESH_MS) while subscribed. `everyMs` may be a function, so one subscriber can
 * speed up while something is in progress. Returns the unsubscribe function.
 */
export function subscribeLive(run: () => void | Promise<void>, everyMs: number | (() => number) = LIVE_REFRESH_MS): () => void {
  const s: Subscriber = { run, everyMs, last: Date.now(), busy: false };
  subscribers.add(s);
  if (timer === null && typeof window !== "undefined") {
    timer = setInterval(() => tick(), TICK_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
  }
  return () => {
    subscribers.delete(s);
    if (subscribers.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    }
  };
}
