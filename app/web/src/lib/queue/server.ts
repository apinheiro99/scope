import { callApi } from "../api-forward";
import type { AiItem, AiQueueView, AiStep, NewAiItem } from "../ai-queue";

export class QueueError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const { status, envelope } = await callApi(method, `/ai-queue${path}`, body);
  if (envelope.status !== "ok") throw new QueueError(status, envelope.reason ?? "the AI queue request failed");
  return envelope.data as T;
}

export const serverQueue = {
  view: () => call<AiQueueView>("GET", ""),
  get: (id: number) => call<AiItem>("GET", `/${id}`),
  enqueue: (item: NewAiItem) => call<AiItem>("POST", "", item),
  claim: (agent: string) => call<(AiItem & { prompt: string }) | null>("POST", "/claim", { agent }),
  progress: (id: number, steps: AiStep[], partial?: string) => call<boolean>("POST", `/${id}/progress`, { steps, partial }),
  answer: (id: number, answer: string, cost: { tokens?: number; costUsd?: number }) => call<void>("POST", `/${id}/answer`, { answer, ...cost }),
  finish: (id: number, result: { error?: string; answer?: string } = {}) => call<void>("POST", `/${id}/finish`, result),
  remove: (id: number) => call<void>("DELETE", `/${id}`),
  interrupted: () => call<void>("POST", "/interrupted", {}),
};
