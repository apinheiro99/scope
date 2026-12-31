// src/onboarding-runtime-control.ts — Onboarding's adoption of the shared runtime-control mechanism (Taiga SCOPE Story #749 / Task #753,
// ADR-0075 shape A: long-lived pool loop). Everything module-specific about WIRING lives here; the state machine itself stays in
// src/runtime-control. The orchestrator keeps no DB handle between passes: it opens one lazily when a pass is admitted and releases it
// when the pass (and its post-pass work) is done, so an idle or stopped onboarding is never a DB holder (the cause of Issue #748).
import { DbDriver } from "./db/driver.ts";
import {
  RuntimeControlClient, admissionPredicate, registerModule, type WithDb, type WorkToken,
} from "./runtime-control/index.ts";

export const ONBOARDING_MODULE = "onboarding";
const DB_HANDLE = { kind: "db_handle", id: "main" } as const;

export interface OnboardingRuntimeControlOptions {
  dbPath: string;
  /** the file-based maintenance fence; while true nothing here opens the DB (RC-4) */
  fenceActive?: () => boolean;
  now?: () => Date;
  /** how often an admitted pass re-reads admission so Stop/maintenance reach `shouldStop` (default 1000 ms) */
  admissionPollMs?: number;
}

export function createOnboardingRuntimeControl(opts: OnboardingRuntimeControlOptions) {
  const fenced = () => (opts.fenceActive ? opts.fenceActive() : false);
  const now = () => (opts.now ? opts.now() : new Date());
  let passDb: DbDriver | null = null;

  /** The pass handle while one is open, otherwise a short-lived open-use-close handle. */
  const withDb: WithDb = async (fn) => {
    if (passDb) return fn(passDb);
    const d = new DbDriver(opts.dbPath);
    try { return await fn(d); } finally { await d.close(); }
  };
  const client = new RuntimeControlClient({ moduleKey: ONBOARDING_MODULE, withDb, fenceActive: fenced, now });
  // A key can be begun again before its previous token ends (the same lane dequeued by two workers, one of which is refused at the
  // claim): one token per begin, ended one-for-one, so a repeated key can never orphan a token and leave in-flight stuck above zero.
  const tokens = new Map<string, WorkToken[]>();
  const kindOf = (key: string) => (key.startsWith("maintenance:") ? "maintenance" : key.startsWith("posting:") ? "posting" : key.startsWith("dispatch:") ? "dispatch" : "lane");

  let watcher: NodeJS.Timeout | null = null;
  let reportTimer: NodeJS.Timeout | null = null;
  const scheduleReport = (): void => {
    if (reportTimer || fenced()) return; // fenced + no DB access: the pending state stays in memory (RC-4)
    reportTimer = setTimeout(() => { reportTimer = null; void client.report().catch(() => undefined); }, 1000);
    reportTimer.unref();
  };

  return {
    client,
    withDb,
    get passDb(): DbDriver | null { return passDb; },

    /** Idempotent: first start registers the module ON (a running supervisor is the current intent); an existing desired state is never rewritten. */
    async register(): Promise<void> {
      await withDb((db) => registerModule(db, { moduleKey: ONBOARDING_MODULE, shape: "pool", initialDesired: "on" }, now()));
    },

    /** Lazily acquires the pass DB handle (tracked as an owned, releasable resource). */
    openPassDb(): DbDriver {
      if (!passDb) {
        passDb = new DbDriver(opts.dbPath);
        client.trackResource({ ...DB_HANDLE });
      }
      return passDb;
    },
    /** Releases the pass DB handle; the process stays alive with zero handles until the next admitted pass. */
    async releasePassDb(): Promise<void> {
      if (!passDb) return;
      const d = passDb;
      passDb = null;
      client.releaseResource(DB_HANDLE.kind, DB_HANDLE.id);
      await d.close();
    },

    /** Synchronous view for runPoolPass: once true no new lane is dequeued; items already in flight finish. */
    shouldStop: (): boolean => fenced() || client.locked,

    /** The shared admission folded into every lane claim (RC-1): Stop/maintenance that commits first wins and nothing is claimed. */
    admission: {
      predicate: (nowIso: string) => (fenced() ? null : admissionPredicate(ONBOARDING_MODULE, nowIso)),
      isLocked: async (): Promise<boolean> => (await client.admit()).admission === "locked",
    },

    /** In-flight accounting for the pool: every dequeued item is work until it is released. A change is reported within a second (coalesced), not at the next heartbeat. */
    work: {
      begin: (key: string): void => { tokens.set(key, [...(tokens.get(key) ?? []), client.beginWork({ kind: kindOf(key), id: key })]); scheduleReport(); },
      end: (key: string): void => {
        const held = tokens.get(key);
        const t = held?.pop();
        if (!held || !t) return;
        if (held.length === 0) tokens.delete(key);
        client.endWork(t);
        scheduleReport();
      },
    },

    /** While a pass runs, keeps `shouldStop` current and reports a Stop/maintenance as draining as soon as it is seen. */
    startAdmissionWatcher(): void {
      if (watcher) return;
      watcher = setInterval(() => {
        void (async () => {
          const before = client.locked;
          await client.admit();
          if (client.locked !== before) await client.report();
        })().catch(() => undefined);
      }, opts.admissionPollMs ?? 1000);
      watcher.unref();
    },
    stopAdmissionWatcher(): void { if (watcher) { clearInterval(watcher); watcher = null; } },
  };
}
