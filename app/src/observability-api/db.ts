import { DbDriver, runtimeDatabaseTarget } from "../db/driver.ts";
import { readFence } from "../maintenance/state.ts";

let driver: DbDriver | null = null;
let lastUsedAt = Date.now();
let releasedBecause: "idle" | "fence" | "restore" | null = null;
let activeRequests = 0;

export const API_DB_IDLE_MS_DEFAULT = 30_000;

const idleMsFromEnv = (): number => {
  const raw = process.env.SCOPE_API_DB_IDLE_MS;
  const n = raw === undefined || raw === "" ? API_DB_IDLE_MS_DEFAULT : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : API_DB_IDLE_MS_DEFAULT;
};

export function beginRequest(): void {
  activeRequests++;
  lastUsedAt = Date.now();
}

export function endRequest(): void {
  activeRequests = Math.max(0, activeRequests - 1);
  lastUsedAt = Date.now();
}

export function fencedByAnotherProcess(): boolean {
  const fence = readFence();
  return fence.active && !fence.stale && fence.lock !== null && fence.lock.pid !== process.pid;
}

export class DbFencedError extends Error {
  constructor() {
    super("the database is under maintenance by another process; try again when it finishes");
    this.name = "DbFencedError";
  }
}

function ensureDriver(): DbDriver {
  if (fencedByAnotherProcess()) {
    void closeDb("fence");
    throw new DbFencedError();
  }
  lastUsedAt = Date.now();
  if (!driver) {
    releasedBecause = null;
    driver = new DbDriver(runtimeDatabaseTarget());
  }
  return driver;
}

export function getDriver(): DbDriver {
  return ensureDriver();
}

export function dbIsOpen(): boolean {
  return driver !== null;
}

export async function closeDb(
  reason: "idle" | "fence" | "restore" = "restore",
): Promise<void> {
  const current = driver;
  driver = null;
  if (current) releasedBecause = reason;
  if (current) await current.close();
}

export function resetDbForTests(): void {
  driver = null;
}

export function startFenceWatcher(
  pollMs = 500,
  opts: { idleMs?: number } = {},
): () => void {
  const idleMs = opts.idleMs ?? idleMsFromEnv();
  const timer = setInterval(() => {
    if (!driver) return;
    if (fencedByAnotherProcess()) void closeDb("fence");
    else if (idleMs > 0 && activeRequests === 0 && Date.now() - lastUsedAt >= idleMs) {
      void closeDb("idle");
    }
  }, pollMs);
  timer.unref();
  return () => clearInterval(timer);
}

export async function withDriverWriteRetry<T>(
  fn: (driver: DbDriver) => Promise<T>,
): Promise<T> {
  return fn(getDriver());
}

export function dbHandleState(): {
  state: "open" | "released";
  releasedBecause: "idle" | "fence" | "restore" | null;
  idleForMs: number | null;
  activeRequests: number;
} {
  return {
    state: driver ? "open" : "released",
    releasedBecause: driver ? null : releasedBecause,
    idleForMs: driver ? Date.now() - lastUsedAt : null,
    activeRequests,
  };
}
