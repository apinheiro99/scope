// src/maintenance/workers.ts — what can still write PostgreSQL while a
// maintenance fence is up: scheduler occurrences still running, job
// processes (scheduled or started by hand) and any other process that holds
// the database file open. Used to drain before a backup and to prove
// quiescence (Taiga SCOPE Story #284).
import fs from "node:fs";
import type { DbDriver } from "../db/driver.ts";
import { readRunningOccurrences, readSchedulerJobs } from "../maintenance-store.ts";
import { JOBS, type JobKey } from "../lib/pipeline-registry.ts";
import type { WorkerState } from "./state.ts";

export interface RunningOccurrence {
  job: string;
  runId: string | null;
  startedAt: string | null;
}

export interface JobProcess {
  pid: number;
  job: JobKey;
  cmdline: string;
}

/** Persistent enabled flag + running occurrence per scheduler job, in registry order. */
export async function readWorkers(db: DbDriver): Promise<{ workers: WorkerState[]; running: RunningOccurrence[] }> {
  const jobs = await readSchedulerJobs(db);
  const running = (await readRunningOccurrences(db)).map((r) => ({ job: r.job_key, runId: r.run_id, startedAt: r.started_at }));
  const enabledByKey = new Map(jobs.map((j) => [j.job_key, j.enabled === 1]));
  const workers: WorkerState[] = JOBS.map((def) => {
    const enabled = enabledByKey.get(def.key) ?? false;
    const isRunning = running.some((r) => r.job === def.key);
    return { job: def.key, label: def.uiLabel, enabled, state: isRunning ? "running" : enabled ? "paused" : "disabled" };
  });
  return { workers, running };
}

/** Job programs (not the scheduler loops) found in /proc, matched by the entrypoint each job spawns. */
export function findJobProcesses(procRoot: string = "/proc"): JobProcess[] {
  const found: JobProcess[] = [];
  for (const entry of safeReaddir(procRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    let cmdline: string;
    try {
      cmdline = fs.readFileSync(`${procRoot}/${entry}/cmdline`, "utf8").split("\0").join(" ").trim();
    } catch {
      continue;
    }
    for (const def of JOBS) {
      const entrypoint = def.spawns;
      if (!entrypoint || !hasPathToken(cmdline, entrypoint)) continue;
      if (hasPathToken(cmdline, def.schedulerFile)) continue; // the scheduler loop itself, not a job run
      found.push({ pid, job: def.key, cmdline: cmdline.slice(0, 200) });
      break;
    }
  }
  return found;
}

/** Other processes holding `dbPath` open (any file descriptor), excluding this process. */
export function findDbHolders(dbPath: string, procRoot: string = "/proc"): number[] {
  let target: string;
  try {
    target = fs.realpathSync(dbPath);
  } catch {
    return [];
  }
  const holders: number[] = [];
  for (const entry of safeReaddir(procRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    const fdDir = `${procRoot}/${entry}/fd`;
    for (const fd of safeReaddir(fdDir)) {
      try {
        if (fs.readlinkSync(`${fdDir}/${fd}`) === target) {
          holders.push(pid);
          break;
        }
      } catch {
        // fd closed meanwhile or not ours to read
      }
    }
  }
  return holders;
}

/** `scan.ts` must match "node src/scan/legacy-scan.ts" / ".../app/scan.ts" but not "scan-scheduler.ts" or "xscan.ts". */
function hasPathToken(cmdline: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[\\s/])${escaped}(\\s|$)`).test(cmdline);
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
