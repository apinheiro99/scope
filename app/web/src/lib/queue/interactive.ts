/** A page that waits for its own answer (form pre-fill, AI search, CV reading) still takes its turn in the queue. */
import { randomUUID } from "node:crypto";
import { TUNNEL_AGENT, type AiItem, type NewAiItem } from "@/lib/ai-queue";
import { serverQueue } from "./server";

const POLL_MS = 500;
const TUNNEL_NOTICE = "Queued for ChatGPT — tell ChatGPT there is work in SCOPE.";

type Watch = { signal: AbortSignal; onText: (chunk: string) => void; onWait: (notice: string) => void };

export async function runQueued(item: Omit<NewAiItem, "ref">, { signal, onText, onWait }: Watch): Promise<AiItem> {
  const { agent } = await serverQueue.view();
  const queued = await serverQueue.enqueue({ ...item, ref: randomUUID() });
  if (agent === TUNNEL_AGENT) onWait(TUNNEL_NOTICE);
  let sent = 0;
  for (;;) {
    const now = await serverQueue.get(queued.id);
    const answer = now.answer ?? "";
    if (answer.length > sent) {
      onText(answer.slice(sent));
      sent = answer.length;
    }
    if (now.status === "done" || now.status === "failed") return now;
    if (signal.aborted) {
      // Leaving the page stops a CLI run, as before. What waits for ChatGPT stays listed on the Queue page.
      if (agent !== TUNNEL_AGENT) await serverQueue.remove(queued.id);
      return now;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** A plain-text response fed by the queued run; `cancel` (the reader left) aborts the wait. */
export function queuedStream(contentType: string, work: (emit: (chunk: string) => void, signal: AbortSignal) => Promise<void>): Response {
  const abort = new AbortController();
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (chunk: string) => {
        if (!abort.signal.aborted && chunk) controller.enqueue(encoder.encode(chunk));
      };
      try {
        await work(emit, abort.signal);
      } finally {
        if (!abort.signal.aborted) controller.close();
      }
    },
    cancel() {
      abort.abort();
    },
  });
  return new Response(stream, { headers: { "Content-Type": contentType, "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" } });
}
