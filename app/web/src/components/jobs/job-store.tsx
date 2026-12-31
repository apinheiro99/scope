"use client";

import { subscribeLive } from "@/lib/live-refresh";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { aiQueue } from "@/lib/ai-queue";
import { toJob, type Job } from "@/lib/queue/job-view";

export type { Job, JobResult, JobStep } from "@/lib/queue/job-view";

type StartOpts = { title: string; subtitle?: string; kind: string; input: string; page?: string; batchId?: string };

type Ctx = {
  jobs: Job[];
  agent: string; // the selected AI tool, "" until the first read
  startJob: (opts: StartOpts) => string | null;
  removeJob: (id: string) => void;
  clearFinished: () => void;
};

const JobsContext = createContext<Ctx | null>(null);
export function useJobs() {
  const c = useContext(JobsContext);
  if (!c) throw new Error("useJobs must be used within <JobsProvider>");
  return c;
}

const BUSY_POLL_MS = 2_000;
const IDLE_POLL_MS = 15_000;

/** A finished job leaves a readable log file, and the screens that show tracker data refetch. */
function onDone(job: Job) {
  fetch("/api/runs/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: job.id, title: job.title, subtitle: job.subtitle, page: job.page, input: job.input, result: job.result, cost: job.cost, steps: job.steps, output: job.text }),
  }).catch(() => {});
  if (job.kind === "evaluate" || job.kind === "pdf") {
    window.dispatchEvent(new CustomEvent("co-job-done", { detail: { kind: job.kind, input: job.input } }));
  }
}

/** The jobs are the AI work queue on the server; what was just asked for shows before the server lists it. */
export function JobsProvider({ children }: { children: React.ReactNode }) {
  const [queued, setQueued] = useState<Job[]>([]);
  const [sending, setSending] = useState<Job[]>([]);
  const [agent, setAgent] = useState("");
  const ids = useRef(new Map<string, number>());
  const unfinished = useRef(new Set<string>());
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    const view = await aiQueue.view();
    const jobs = view.items.map((item) => toJob(item, view.agent));
    ids.current = new Map(view.items.map((item) => [item.ref, item.id]));
    for (const job of jobs) {
      if (job.status === "running") unfinished.current.add(job.id);
      else if (unfinished.current.delete(job.id) && job.status === "done") onDone(job);
    }
    setAgent(view.agent);
    setQueued(jobs);
    setSending((list) => list.filter((job) => job.status === "error" || !ids.current.has(job.id)));
  }, []);

  const busy = useRef(false);
  busy.current = sending.some((j) => j.status === "running") || queued.some((j) => j.status === "running");
  useEffect(() => {
    const read = () => refresh().catch(() => {});
    void read();
    return subscribeLive(read, () => (busy.current ? BUSY_POLL_MS : IDLE_POLL_MS));
  }, [refresh]);

  // A new item is read at once instead of at the next tick.
  const startJob = useCallback(
    (opts: StartOpts): string | null => {
      const id = `job-${Date.now()}-${seq.current++}`;
      const job: Job = { id, ...opts, status: "running", steps: [{ kind: "status", label: "Adding to the queue…", ts: Date.now() }], text: "", startedAt: Date.now() };
      setSending((list) => [job, ...list]);
      unfinished.current.add(id);
      const failed = (label: string) =>
        setSending((list) => list.map((j) => (j.id === id ? { ...j, status: "error", endedAt: Date.now(), steps: [{ kind: "status", label, ts: Date.now() }] } : j)));
      fetch("/api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ref: id, ...opts }) })
        .then(async (res) => {
          if (res.ok) return refresh();
          const e = (await res.json().catch(() => ({}))) as { error?: string };
          failed(e.error || "Failed to start");
        })
        .catch(() => failed("Connection error"));
      return id;
    },
    [refresh],
  );

  const removeJob = useCallback(
    (ref: string) => {
      setSending((list) => list.filter((j) => j.id !== ref));
      setQueued((list) => list.filter((j) => j.id !== ref));
      const id = ids.current.get(ref);
      if (id !== undefined) aiQueue.remove(id).finally(() => void refresh().catch(() => {}));
    },
    [refresh],
  );

  const clearFinished = useCallback(() => {
    setSending((list) => list.filter((j) => j.status === "running"));
    setQueued((list) => list.filter((j) => j.status === "running"));
    aiQueue.clearFinished().finally(() => void refresh().catch(() => {}));
  }, [refresh]);

  const known = new Set(queued.map((j) => j.id));
  const jobs = [...sending.filter((j) => !known.has(j.id)), ...queued];

  return <JobsContext.Provider value={{ jobs, agent, startJob, removeJob, clearFinished }}>{children}</JobsContext.Provider>;
}
