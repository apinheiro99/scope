/** The AI work queue as the pages and the web server see it (src/ai-queue/queue.ts is the store). */
export const TUNNEL_AGENT = "chatgpt-tunnel";
/** Kinds started as background jobs; each has its own Claude tool policy. */
export const JOB_KINDS = ["evaluate", "pdf", "research", "fix-portal", "career-site"];

export type AiStatus = "waiting" | "running" | "answered" | "done" | "failed";
export type AiStep = { kind: "tool" | "status"; label: string; ts: number };
export type NewAiItem = {
  ref: string;
  kind: string;
  title: string;
  subtitle?: string;
  page?: string;
  input: string;
  batchId?: string;
  prompt: string;
  /** What ChatGPT gets instead: null when the task needs a tool that runs on this machine. */
  remotePrompt: string | null;
};
export type AiItem = {
  id: number;
  ref: string;
  kind: string;
  title: string;
  subtitle: string | null;
  page: string | null;
  input: string;
  batchId: string | null;
  status: AiStatus;
  agent: string | null;
  answer: string | null;
  steps: AiStep[];
  error: string | null;
  tokens: number | null;
  costUsd: number | null;
  createdAt: string;
  finishedAt: string | null;
};
export type AiQueueView = { agent: string; waiting: number; items: AiItem[] };

const BASE = "/api/observability/ai-queue";

async function browserCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const envelope = (await res.json()) as { status?: string; data?: T; reason?: string };
  if (envelope.status !== "ok") throw new Error(envelope.reason ?? "request failed");
  return envelope.data as T;
}

/** For the browser. The web server's own calls are in lib/queue/server.ts. */
export const aiQueue = {
  view: () => browserCall<AiQueueView>("GET", ""),
  setAgent: (agent: string) => browserCall<void>("PUT", "/agent", { agent }),
  remove: (id: number) => browserCall<void>("DELETE", `/${id}`),
  clearFinished: () => browserCall<void>("DELETE", ""),
};
