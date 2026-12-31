// lib/read/sources.ts — read model for source/discovery registry health.
// Counts and the last Discovery run, plus a bounded candidate list (Story #196: the lifecycle
// proposed | enabled | unsupported | disabled now has clear canonical semantics, so the operator can
// see what Discovery proposed and what is promotable). Read-only.

export type SourcesSummary = {
  total: number;
  byProvider: unknown[];
  byScanStatus: unknown[];
  byRegistryStatus: unknown[];
  enabledCount: number;
  /** Proposed, known provider, endpoint present and live-confirmed: eligible for the explicit promotion. */
  promotableCount: number;
  lastDiscoveryRun: DiscoveryRunRow | null;
};

export type DiscoveryRunRow = {
  runId: string;
  trigger: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  signalsRead: number;
  candidates: number;
  proposedCreated: number;
  refreshed: number;
  confirmed: number;
  errors: number;
  errorMessage: string | null;
};

export type CandidateRow = {
  id: number;
  company: string;
  provider: string;
  endpoint: string | null;
  registryStatus: string;
  scanStatus: string;
  discoveryMethod: string;
  discoverySignal: string | null;
  discoveryEvidence: string | null;
  confirmedAt: string | null;
  promotable: boolean;
  firstSeenAt: string;
};

export const REGISTRY_STATUSES = ["proposed", "enabled", "unsupported", "disabled"] as const;

import type { DbDriver } from "../../db/driver.ts";
export async function getSourcesSummaryAsync(db: DbDriver): Promise<SourcesSummary> {
  const [byProvider, byScanStatus, byRegistryStatus, totalRows, enabledRows, promotableRows, lastRows] = await Promise.all([
    db.query("SELECT provider, COUNT(*) AS count FROM sources GROUP BY provider ORDER BY provider"),
    db.query("SELECT scan_status, COUNT(*) AS count FROM sources GROUP BY scan_status ORDER BY scan_status"),
    db.query("SELECT registry_status, COUNT(*) AS count FROM sources GROUP BY registry_status ORDER BY registry_status"),
    db.query<{ count: number }>("SELECT COUNT(*) AS count FROM sources"),
    db.query<{ count: number }>("SELECT COUNT(*) AS count FROM sources WHERE registry_status = 'enabled'"),
    db.query<{ count: number }>("SELECT COUNT(*) AS count FROM sources WHERE registry_status = 'proposed' AND provider <> 'unknown' AND endpoint IS NOT NULL AND confirmed_at IS NOT NULL"),
    db.query<DiscoveryRunRow>(`SELECT run_id AS "runId", trigger, status, started_at AS "startedAt", finished_at AS "finishedAt", signals_read AS "signalsRead",
              candidates, proposed_created AS "proposedCreated", refreshed, confirmed, errors, error_message AS "errorMessage"
       FROM discovery_runs ORDER BY id DESC LIMIT 1`),
  ]);
  return { total: Number(totalRows[0]?.count ?? 0), byProvider, byScanStatus, byRegistryStatus, enabledCount: Number(enabledRows[0]?.count ?? 0), promotableCount: Number(promotableRows[0]?.count ?? 0), lastDiscoveryRun: lastRows[0] ?? null };
}
export async function listSourceCandidatesAsync(db: DbDriver, status: string, limit: number): Promise<CandidateRow[]> {
  const rows = await db.query<Omit<CandidateRow, "promotable">>(
    `SELECT s.id, c.name AS company, s.provider, s.endpoint, s.registry_status AS "registryStatus", s.scan_status AS "scanStatus",
            s.discovery_method AS "discoveryMethod", s.discovery_signal AS "discoverySignal", s.discovery_evidence AS "discoveryEvidence",
            s.confirmed_at AS "confirmedAt", s.first_seen_at AS "firstSeenAt"
       FROM sources s JOIN companies c ON c.id = s.company_id
      WHERE s.registry_status = ? ORDER BY s.id LIMIT ?`, [status, limit]);
  return rows.map((r) => ({ ...r, promotable: r.registryStatus === "proposed" && r.provider !== "unknown" && !!r.endpoint && !!r.confirmedAt }));
}
