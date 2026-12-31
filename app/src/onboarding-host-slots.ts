// persistence-role: read-model — reads the learned host capacity; writes nothing.
// src/onboarding-host-slots.ts — how many requests may run at once against one host, as the dispatcher sees it.
// Politeness is per host: a saturated host is skipped while workers continue with the next one. The posting lease (execution-lease.ts)
// enforces the same limit across processes; this view only avoids dequeuing work whose lease would be refused.
import type { DbDriver } from "./db/driver.ts";
import { onboardingScopeOf } from "./onboarding-eligibility-store.ts";

/** Public job-board APIs built for this traffic. */
const JOB_BOARD_API_LANES = new Set(["greenhouse-api", "ashby-api", "lever-api"]);
const JOB_BOARD_API_CEILING = 8;
const WEBSITE_CEILING = 3;
/** Matches the first probe of provider-retry-capacity.ts for a host that has no learned row yet. */
const UNKNOWN_HOST_LIMIT = 2;

/** Upper bound of the learned concurrency of a host. */
export function hostConcurrencyCeiling(host: string): number {
  return JOB_BOARD_API_LANES.has(onboardingScopeOf(`https://${host}/`).provider) ? JOB_BOARD_API_CEILING : WEBSITE_CEILING;
}

export class HostSlots {
  private learned = new Map<string, number>();
  private readonly inFlight = new Map<string, number>();

  async refresh(db: DbDriver): Promise<void> {
    const rows = await db.query<{ provider: string; probe_concurrency: number }>("SELECT provider, probe_concurrency FROM provider_retry_capacity");
    this.learned = new Map(rows.map((r) => [r.provider, Number(r.probe_concurrency)]));
  }

  available(host: string): boolean {
    const limit = Math.min(this.learned.get(host) ?? UNKNOWN_HOST_LIMIT, hostConcurrencyCeiling(host));
    return (this.inFlight.get(host) ?? 0) < limit;
  }

  take(host: string): void {
    this.inFlight.set(host, (this.inFlight.get(host) ?? 0) + 1);
  }

  release(host: string): void {
    this.inFlight.set(host, Math.max(0, (this.inFlight.get(host) ?? 0) - 1));
  }
}
