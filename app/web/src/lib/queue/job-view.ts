/** A queue item as the worker screens show it. */
import { TUNNEL_AGENT, type AiItem, type AiStep } from "../ai-queue.ts";
import { scoreTone } from "../format.ts";

export type JobStep = AiStep;
export type JobResult = { score: number | null; summary: string; tone: "good" | "warn" | "bad" | "muted" };

export type Job = {
  id: string;
  title: string;
  subtitle?: string;
  page?: string; // route the job was launched from / refers to
  input?: string; // the URL/posting it processed (links inbox rows to their worker)
  kind?: string;
  batchId?: string; // groups jobs fired together (e.g. "evaluate all Anthropic")
  status: "running" | "done" | "error";
  waiting?: boolean; // still in line: nothing has started on it
  steps: JobStep[];
  text: string;
  result?: JobResult;
  cost?: { tokens: number; usd?: number }; // per-run token cost — local only
  startedAt: number;
  endedAt?: number;
};

export function parseVerdict(text: string): JobResult {
  const m = text.match(/VERDICT:\s*([\d.]+)\s*\/\s*5\s*[—:|-]+\s*(.+)/i);
  if (m) {
    const score = parseFloat(m[1]);
    return { score, summary: m[2].trim().replace(/\s+/g, " ").slice(0, 90), tone: scoreTone(`${score}`) };
  }
  const s = text.match(/\b([0-5](?:\.\d)?)\s*\/\s*5\b/);
  if (s) {
    const score = parseFloat(s[1]);
    return { score, summary: "", tone: scoreTone(`${score}`) };
  }
  return { score: null, summary: "", tone: "muted" };
}

function waitingLabel(agent: string): string {
  return agent === TUNNEL_AGENT ? "Waiting for ChatGPT" : "Waiting in the queue";
}

export function toJob(item: AiItem, agent: string): Job {
  const status = item.status === "done" ? "done" : item.status === "failed" ? "error" : "running";
  const at = Date.parse(item.createdAt);
  const steps = [...item.steps];
  if (item.status === "waiting") steps.push({ kind: "status", label: waitingLabel(agent), ts: at });
  if (item.error) steps.push({ kind: "status", label: item.error, ts: Date.parse(item.finishedAt ?? item.createdAt) });
  const text = item.answer ?? "";
  return {
    id: item.ref,
    title: item.title,
    subtitle: item.subtitle ?? undefined,
    page: item.page ?? undefined,
    input: item.input,
    kind: item.kind,
    batchId: item.batchId ?? undefined,
    status,
    waiting: item.status === "waiting",
    steps,
    text,
    result: status === "done" ? parseVerdict(text) : undefined,
    cost: status === "done" && item.tokens ? { tokens: item.tokens, usd: item.costUsd ?? undefined } : undefined,
    startedAt: at,
    endedAt: item.finishedAt ? Date.parse(item.finishedAt) : undefined,
  };
}
