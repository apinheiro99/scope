// Canonical owner of onboarding worker-class concurrency (ADR-0093, STD-0006).
import type { DbDriver } from "./db/driver.ts";

export const ONBOARDING_WORKER_CLASSES = ["execution", "discovery", "heavy", "retry"] as const;
export type OnboardingWorkerClass = (typeof ONBOARDING_WORKER_CLASSES)[number];

export const MIN_WORKERS_PER_CLASS = 1;
export const MAX_WORKERS_PER_CLASS = 10;
export const DEFAULT_WORKER_MAX: Record<OnboardingWorkerClass, number> = {
  execution: 2,
  discovery: 2,
  heavy: 1,
  retry: 1,
};

/**
 * What a worker of each class serves, in order: its own queue, then the queues it helps when its own has nothing to start.
 * Browser-bound work (Heavy, new-site Discovery) never spreads to the HTTP workers (Execution, Retry), so slow pages cannot occupy them all.
 */
export const CLASS_SERVICE_ORDER: Record<OnboardingWorkerClass, readonly OnboardingWorkerClass[]> = {
  execution: ["execution", "retry"],
  retry: ["retry", "execution"],
  discovery: ["discovery", "execution", "retry"],
  heavy: ["heavy", "discovery", "execution", "retry"],
};

export const WORKER_MAX_SETTING_KEY: Record<OnboardingWorkerClass, string> = {
  execution: "onboarding_workers_execution_max",
  discovery: "onboarding_workers_discovery_max",
  heavy: "onboarding_workers_heavy_max",
  retry: "onboarding_workers_retry_max",
};

export type OnboardingWorkerMaxima = Record<OnboardingWorkerClass, number>;

function normalized(raw: unknown, fallback: number): number {
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  return typeof n === "number" && Number.isInteger(n) && n >= MIN_WORKERS_PER_CLASS && n <= MAX_WORKERS_PER_CLASS ? n : fallback;
}

export async function readOnboardingWorkerMaxima(db: DbDriver): Promise<OnboardingWorkerMaxima> {
  const keys = Object.values(WORKER_MAX_SETTING_KEY);
  const rows = await db.query<{ key: string; value: string }>(
    `SELECT key,value FROM runtime_settings WHERE key IN (${keys.map(() => "?").join(",")})`, keys,
  );
  const values = new Map(rows.map((r) => [r.key, r.value]));
  return Object.fromEntries(ONBOARDING_WORKER_CLASSES.map((kind) => [
    kind,
    normalized(values.get(WORKER_MAX_SETTING_KEY[kind]), DEFAULT_WORKER_MAX[kind]),
  ])) as OnboardingWorkerMaxima;
}

export type WorkerMaximaPatchResult =
  | { kind: "ok"; maxima: OnboardingWorkerMaxima }
  | { kind: "invalid"; reason: string };

export async function setOnboardingWorkerMaxima(
  db: DbDriver,
  patch: Partial<Record<OnboardingWorkerClass, unknown>>,
  nowIso: string,
): Promise<WorkerMaximaPatchResult> {
  const current = await readOnboardingWorkerMaxima(db);
  for (const kind of ONBOARDING_WORKER_CLASSES) {
    if (!(kind in patch)) continue;
    const raw = patch[kind];
    const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
    if (typeof n !== "number" || !Number.isInteger(n) || n < MIN_WORKERS_PER_CLASS || n > MAX_WORKERS_PER_CLASS) {
      return { kind: "invalid", reason: `${kind} must be an integer from ${MIN_WORKERS_PER_CLASS} to ${MAX_WORKERS_PER_CLASS}` };
    }
    current[kind] = n;
  }
  await db.transaction(async (tx) => {
    for (const kind of ONBOARDING_WORKER_CLASSES) {
      await tx.query(
        `INSERT INTO runtime_settings(key,value,updated_at) VALUES(?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        [WORKER_MAX_SETTING_KEY[kind], String(current[kind]), nowIso],
      );
    }
  });
  return { kind: "ok", maxima: current };
}

/** Internal maintenance work is charged to one of the four product worker classes; it never creates a fifth pool. */
export const MAINTENANCE_WORKER_CLASS = {
  "maintenance:expired-recheck": "retry",
  "maintenance:revalidation": "retry",
  "maintenance:discovery": "discovery",
  "maintenance:reprobe": "discovery",
  "maintenance:strategy-health": "discovery",
} as const satisfies Record<string, OnboardingWorkerClass>;

export function workerClassForClaimKey(key: string): OnboardingWorkerClass {
  if (key.startsWith("posting:")) return "execution";
  if (key.startsWith("retry:")) return "retry";
  if (key.startsWith("heavy:")) return "heavy";
  if (key in MAINTENANCE_WORKER_CLASS) return MAINTENANCE_WORKER_CLASS[key as keyof typeof MAINTENANCE_WORKER_CLASS];
  return "discovery"; // the only unprefixed claim is a Discovery lane
}
