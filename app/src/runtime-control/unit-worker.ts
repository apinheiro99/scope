// src/runtime-control/unit-worker.ts — the shared runtime-control wiring for a UNIT worker: a short-lived process that takes units of
// work one at a time under a lease and exits when its cycle is over (ADR-0075 shape "unit"; Taiga SCOPE Story #749 / Task #760). It knows no
// module. The worker keeps its own unit loop, lease and business rules; this file owns admission, in-flight accounting, resource reporting
// and the truthful state of a process that is not always alive:
//  - the module is registered (idempotent) hosted by the module that spawns it, so a locked host locks the worker too (host_locked);
//  - admission is read between units (`gate`, the existing shouldStop boundary): after a Stop/lock no NEW unit is taken, the unit in hand finishes;
//  - a unit is in-flight work from the moment its lease is taken until it is settled; the heartbeat timer is the one resource a live worker owns;
//  - when the cycle ends the worker reports `stopped` (nothing is running, nothing is held), so a finished run never ages into heartbeat_stale.
// Everything here opens the database per call (no handle kept) and is silent while the maintenance fence is up (RC-4).
import { DbDriver } from "../db/driver.ts";
import { RuntimeControlClient, type WithDb, type WorkToken } from "./client.ts";
import { registerModule, reportState } from "./store.ts";

export interface UnitRuntimeControlOptions {
  moduleKey: string;
  /** the module that spawns this worker; its desired state also gates this one */
  hostModuleKey?: string;
  dbPath: string;
  /**
   * The worker's own connection. A unit worker runs its cycle on a handle it already holds; opening a second connection in the same process
   * would make a write wait synchronously (busy_timeout) on a transaction the worker itself keeps open across awaits. With `db` every control
   * write is one short statement/transaction on that same handle, awaited at a unit boundary, never concurrent with the worker's own statements.
   */
  db?: DbDriver;
  fenceActive?: () => boolean;
  now?: () => Date;
  heartbeatMs?: number;
  /** desired state used only when the module is first registered (default on: it inherits the host's gate) */
  initialDesired?: "on" | "off";
}

export function createUnitRuntimeControl(opts: UnitRuntimeControlOptions) {
  const fenced = () => (opts.fenceActive ? opts.fenceActive() : false);
  const now = () => (opts.now ? opts.now() : new Date());
  const withDb: WithDb = async (fn) => {
    if (opts.db) return fn(opts.db);
    const d = new DbDriver(opts.dbPath);
    try { return await fn(d); } finally { await d.close(); }
  };
  const client = new RuntimeControlClient({ moduleKey: opts.moduleKey, withDb, fenceActive: fenced, now });
  let timer: NodeJS.Timeout | null = null;
  const swallow = (p: Promise<unknown>) => { void p.catch(() => undefined); };

  return {
    client,

    /** True when this worker may take a NEW unit (admission open). A read failure counts as open: the worker never stalls on a broken control plane. */
    async admitted(): Promise<boolean> {
      return (await client.admit().catch(() => ({ admission: "open" as const }))).admission === "open";
    },

    /** Registers the module (idempotent), publishes the first state and starts the liveness timer. Fenced => nothing is opened. */
    async start(): Promise<void> {
      client.trackResource({ kind: "timer", id: "heartbeat", releasable: false });
      if (!fenced()) {
        await withDb((db) => registerModule(db, { moduleKey: opts.moduleKey, shape: "unit", hostModuleKey: opts.hostModuleKey, initialDesired: opts.initialDesired ?? "on" }, now())).catch(() => undefined);
        await client.admit().catch(() => undefined);
        await client.report().catch(() => undefined);
      }
      if (!timer) {
        // liveness only (one UPDATE statement): a state change is reported at the unit boundary that causes it
        timer = setInterval(() => { swallow(client.heartbeat()); }, opts.heartbeatMs ?? 30_000);
        timer.unref();
      }
    },

    /** A unit (its lease taken) is in-flight work until `end` is called with the returned token. */
    async beginUnit(id: string): Promise<WorkToken> {
      const token = client.beginWork({ kind: "unit", id });
      await client.report().catch(() => undefined);
      return token;
    },
    async endUnit(token: WorkToken): Promise<void> {
      client.endWork(token);
      await client.report().catch(() => undefined);
    },

    /** The cycle is over: stop the timer and publish `stopped` (no process, nothing in flight, nothing held). */
    async concludeRun(): Promise<void> {
      if (timer) { clearInterval(timer); timer = null; }
      client.releaseResource("timer", "heartbeat");
      if (fenced()) return;
      const t = now();
      await withDb((db) => reportState(db, { moduleKey: opts.moduleKey, operational: "stopped", inFlight: 0, inFlightItems: [], resources: [], pid: process.pid, observedAt: t }, t)).catch(() => undefined);
    },
  };
}
