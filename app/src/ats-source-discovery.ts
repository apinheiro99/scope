#!/usr/bin/env node
// src/ats-source-discovery.ts — ATS Source Discovery (Taiga SCOPE Story #196 / Task #227, Epic #186,
// ADR-0043 arrows A7/A8). An independent job: it reads Canonical Postings signals (and operator-invoked
// seeds), records candidate ATS boards in the `sources` registry as `proposed`, and never touches the
// funnel (no intake queue, no pipeline lock, no posting write). It is NOT a vacancy sweep — fetching and
// filtering jobs is scan-ats-full.ts / ATS Source Scan, which this stage never runs.
//
// Rules the stage enforces:
//  - a found URL is a signal, never ATS confirmation: only a live probe (board exists AND lists >= 1 job)
//    records `confirmed_at`;
//  - every new row is `proposed` (provider 'unknown' -> `unsupported`); only `promoteSource` — an explicit
//    operator command, never the scheduler — makes a confirmed source `enabled` (ATS Source Scan's list);
//  - a run is persisted in `discovery_runs`; one run at a time, a crashed `running` row is closed as failed.
//
// CLI:  node src/ats-source-discovery.ts run [--run-id ID] [--trigger scheduler|manual] [--probe N] [--seed yc|a16z] [--seed-limit N]
//       node src/ats-source-discovery.ts promotable
//       node src/ats-source-discovery.ts promote <sourceId...> [--actor NAME]
import { fileURLToPath } from "node:url";
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import { admitOrExit } from "./maintenance/state.ts";
import { getOrCreateCompany } from "./company-store.ts";
import {
  readPostingSignals, proposeSource, confirmSource, listUnconfirmed, listPromotable, promoteSource, closeStaleRuns, startRun, finishRun,
  type RunCounters, type SourceRow, type PromotionOutcome,
} from "./source-discovery-store.ts";

/** A run that has been `running` this long without an outcome is treated as interrupted. */
export const STALE_RUN_HOURS = 6;

export interface Detected { providerId: string; endpoint: string | null }
export interface ProbeResult { ok: boolean; jobCount: number; reason?: string }
export interface SeedBoard { company: string; provider: string; careersUrl: string; endpoint: string | null; jobCount: number }

/** Ports to the outside world, injectable so the stage is testable without network. */
export interface DiscoveryDeps {
  detect(url: string): Promise<Detected | null>;
  probe(source: { company: string; provider: string; endpoint: string; careersUrl: string | null }): Promise<ProbeResult>;
  resolveSeed(name: "yc" | "a16z", limit: number): Promise<{ boards: SeedBoard[]; companiesTried: number }>;
  now(): string;
}

export interface RunOptions {
  runId: string;
  trigger: "scheduler" | "manual";
  /** Max live probes against already-proposed, unconfirmed sources. 0 (default) = no network. */
  probeLimit?: number;
  seed?: "yc" | "a16z";
  seedLimit?: number;
}

export interface RunSummary extends RunCounters {
  status: "success" | "partial" | "failed" | "skipped";
  runDbId: number | null;
  message: string | null;
}

const EMPTY: RunCounters = { signalsRead: 0, candidates: 0, proposedCreated: 0, refreshed: 0, noBoard: 0, confirmed: 0, errors: 0 };

export async function defaultDeps(): Promise<DiscoveryDeps> {
  const registry: any = await import("../lib/source-registry.ts");
  // @ts-expect-error no .d.ts for this untyped .mjs lib
  const { makeHttpCtx }: any = await import("../providers/_http.mjs");
  const ctx = makeHttpCtx();
  return {
    detect: (url) => registry.detectProviderForUrl(url),
    async probe(s) {
      const providers: Map<string, any> = await registry.getProviders();
      const provider = providers.get(s.provider);
      if (!provider) return { ok: false, jobCount: 0, reason: `no provider plugin '${s.provider}'` };
      try {
        const jobs = await provider.fetch({ name: s.company, careers_url: s.careersUrl ?? s.endpoint, api: s.endpoint, provider: s.provider }, { ...ctx, maxPages: 1 });
        const jobCount = Array.isArray(jobs) ? jobs.length : 0;
        return jobCount > 0 ? { ok: true, jobCount } : { ok: false, jobCount: 0, reason: "board exists but lists no jobs" };
      } catch (err) {
        return { ok: false, jobCount: 0, reason: (err as Error).message };
      }
    },
    async resolveSeed(name, limit) {
      // @ts-expect-error no .d.ts for this untyped .mjs lib
      const seeds: any = await import("../seeds/vc-portfolios.mjs");
      const discover = await import("./scan/discover-ats.ts");
      const all: { name: string; slug?: string; website?: string }[] = name === "yc" ? await seeds.fetchYCCompanies() : await seeds.fetchA16zCompanies();
      const companies = all.slice(0, limit);
      const { resolved } = await discover.runDiscovery(companies, { ctx });
      const boards: SeedBoard[] = [];
      for (const r of resolved as { name: string; vendor: string; careers_url: string; jobCount: number }[]) {
        const hit = await registry.detectProviderForUrl(r.careers_url);
        boards.push({ company: r.name, provider: r.vendor, careersUrl: r.careers_url, endpoint: hit?.endpoint ?? null, jobCount: r.jobCount });
      }
      return { boards, companiesTried: companies.length };
    },
    now: () => new Date().toISOString(),
  };
}

/** Strips the markup leftover some legacy rows carry (Issue #245); the stored URL is not rewritten. */
const cleanUrl = (u: string) => u.replace(/^~~/, "");

/** One Discovery run. Safe to call repeatedly: idempotent on the source identity. */
export async function runAtsSourceDiscovery(db: DbDriver, deps: DiscoveryDeps, opts: RunOptions): Promise<RunSummary> {
  const started = deps.now();
  await closeStaleRuns(db, new Date(Date.parse(started) - STALE_RUN_HOURS * 3_600_000).toISOString(), started);
  const runDbId = await startRun(db, opts.runId, opts.trigger, started);
  if (runDbId === null) return { ...EMPTY, status: "skipped", runDbId: null, message: "another Discovery run is still running" };

  const c: RunCounters = { ...EMPTY };
  const problems: string[] = [];
  try {
    // 1. Canonical Postings signals -> proposed sources (read-only on postings; one short write transaction).
    const signals = await readPostingSignals(db);
    c.signalsRead = signals.length;
    const boards = new Map<string, { companyId: number; provider: string; endpoint: string; url: string; sampleSourceId: number }>();
    for (const s of signals) {
      let hit: Detected | null = null;
      try { hit = await deps.detect(cleanUrl(s.canonicalUrl)); } catch { c.errors += 1; continue; }
      if (!hit || !hit.endpoint) continue; // not a recognised ATS URL: no signal, no row
      // A provider whose detect() only echoes the posting URL (amazon.jobs) names no board: a job page is
      // not a source. Skip it rather than register one "source" per posting.
      if (hit.endpoint === cleanUrl(s.canonicalUrl)) { c.noBoard += 1; continue; }
      const key = `${s.companyId}|${hit.providerId}|${hit.endpoint}`;
      if (!boards.has(key)) boards.set(key, { companyId: s.companyId, provider: hit.providerId, endpoint: hit.endpoint, url: cleanUrl(s.canonicalUrl), sampleSourceId: s.sampleSourceId });
    }
    c.candidates = boards.size;
    const now = deps.now();
    await db.transaction(async (tx) => {
      for (const b of boards.values()) {
        const r = await proposeSource(tx, { companyId: b.companyId, provider: b.provider, boardIdentifier: b.endpoint, endpoint: b.endpoint, careersUrl: b.url, signal: "posting_sources", evidence: `posting_sources.id=${b.sampleSourceId} ${b.url}` }, now);
        if (r.created) c.proposedCreated += 1; else c.refreshed += 1;
      }
    });

    // 2. Seeds (operator-invoked): resolve names to live boards; only resolved boards become rows.
    if (opts.seed) {
      try {
        const { boards: seeded, companiesTried } = await deps.resolveSeed(opts.seed, opts.seedLimit ?? 50);
        for (const b of seeded) {
          const companyId = await getOrCreateCompany(db, b.company);
          if (!companyId || !b.endpoint) continue;
          const r = await proposeSource(db, { companyId, provider: b.provider, boardIdentifier: b.endpoint, endpoint: b.endpoint, careersUrl: b.careersUrl, signal: `seed:${opts.seed}`, evidence: `${companiesTried} seed companies probed`, confirmationEvidence: `seed probe: board lists ${b.jobCount} job(s)` }, deps.now());
          c.candidates += 1;
          if (r.created) c.proposedCreated += 1; else c.refreshed += 1;
        }
      } catch (err) { c.errors += 1; problems.push(`seed ${opts.seed}: ${(err as Error).message}`); }
    }

    // 3. Live confirmation of already-proposed sources, bounded and opt-in.
    if ((opts.probeLimit ?? 0) > 0) {
      for (const s of await listUnconfirmed(db, opts.probeLimit as number)) {
        const r = await deps.probe({ company: s.companyName, provider: s.provider, endpoint: s.endpoint as string, careersUrl: null });
        if (r.ok) {
          if (await confirmSource(db, s.id, `live probe: board lists ${r.jobCount} job(s)`, deps.now())) c.confirmed += 1;
        } else {
          c.errors += 1;
          problems.push(`source ${s.id} (${s.provider}): ${r.reason ?? "probe failed"}`);
        }
      }
    }
    const status = c.errors > 0 ? "partial" : "success";
    await finishRun(db, runDbId, status, c, problems.length ? problems.slice(0, 5).join("; ") : null, deps.now());
    return { ...c, status, runDbId, message: problems[0] ?? null };
  } catch (err) {
    const message = (err as Error).message;
    c.errors += 1;
    await finishRun(db, runDbId, "failed", c, message, deps.now());
    return { ...c, status: "failed", runDbId, message };
  }
}

export { listPromotable, promoteSource };
export type { SourceRow, PromotionOutcome };

// --- CLI -------------------------------------------------------------------

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function openDriver(): Promise<DbDriver> {
  const target = runtimeDatabaseTarget();
  return new DbDriver(target);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "run") {
    admitOrExit("ats-source-discovery");
    const db = await openDriver();
    try {
      const seed = flag(rest, "--seed");
      if (seed && seed !== "yc" && seed !== "a16z") { console.error("--seed must be yc or a16z"); return 2; }
      const summary = await runAtsSourceDiscovery(db, await defaultDeps(), {
        runId: flag(rest, "--run-id") ?? `discovery-${Date.now().toString(36)}`,
        trigger: flag(rest, "--trigger") === "scheduler" ? "scheduler" : "manual",
        probeLimit: Number(flag(rest, "--probe") ?? 0) || 0,
        seed: seed as "yc" | "a16z" | undefined,
        seedLimit: Number(flag(rest, "--seed-limit") ?? 50) || 50,
      });
      console.log(JSON.stringify(summary));
      return summary.status === "failed" ? 1 : 0;
    } finally { await db.close(); }
  }
  if (cmd === "promotable") {
    const db = await openDriver();
    try { console.log(JSON.stringify(await listPromotable(db), null, 2)); return 0; } finally { await db.close(); }
  }
  if (cmd === "promote") {
    const ids = rest.filter((a) => /^\d+$/.test(a)).map(Number);
    if (ids.length === 0) { console.error("usage: promote <sourceId...> [--actor NAME]"); return 2; }
    const db = await openDriver();
    try {
      const actor = flag(rest, "--actor") ?? "operator";
      let refused = 0;
      for (const id of ids) {
        const r = await promoteSource(db, id, actor, new Date().toISOString());
        if (r.outcome === "refused" || r.outcome === "not_found") refused += 1;
        console.log(JSON.stringify(r));
      }
      return refused > 0 ? 1 : 0;
    } finally { await db.close(); }
  }
  console.error("usage: ats-source-discovery.ts run|promotable|promote");
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
}
