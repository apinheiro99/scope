/**
 * Takes the queue one item at a time, oldest first, with the agent the person picked. With the ChatGPT tunnel
 * SCOPE starts nothing: it only saves what ChatGPT answered.
 */
import { TUNNEL_AGENT, type AiItem, type AiStep } from "@/lib/ai-queue";
import { createCvEnvelopeFilter } from "@/lib/cv-envelope.mjs";
import { acquireTrackerWrite, releaseTrackerWrite } from "@/lib/core/run-registry";
import { serverQueue } from "./server";
import { noOutputError, runCli } from "./run-cli";
import { checkEvaluationRun, reportEntries, settle } from "./settle";

const HEARTBEAT_MS = 1_000;
const WRITES_TRACKER = ["evaluate", "pdf"];

/** A row delete must not race the tracker merge (lib/core/run-registry). */
async function whileWritingTracker<T>(kind: string, work: () => Promise<T>): Promise<T> {
  const write = WRITES_TRACKER.includes(kind) ? acquireTrackerWrite() : null;
  try {
    return await work();
  } finally {
    if (write !== null) releaseTrackerWrite(write);
  }
}

async function execute(item: AiItem & { prompt: string }, cliId: string): Promise<void> {
  const steps: AiStep[] = [];
  const envelope = item.kind === "pdf" ? createCvEnvelopeFilter() : null;
  let shown = "";
  const abort = new AbortController();
  // The beat shows progress, and notices an item the person removed: its CLI is stopped.
  const beat = setInterval(() => {
    serverQueue.progress(item.id, steps, shown || undefined).then(
      (alive) => alive || abort.abort(),
      () => undefined,
    );
  }, HEARTBEAT_MS);
  try {
    const reportsBefore = item.kind === "evaluate" ? reportEntries() : [];
    const run = await runCli({
      cliId,
      kind: item.kind,
      prompt: item.prompt,
      signal: abort.signal,
      onText: (chunk) => void (shown += envelope ? envelope.push(chunk) : chunk),
      onStep: (kind, label) => void steps.push({ kind, label, ts: Date.now() }),
    });
    if (abort.signal.aborted) return;
    clearInterval(beat);
    await serverQueue.progress(item.id, steps);

    let failed = noOutputError(run);
    if (item.kind === "evaluate") failed = checkEvaluationRun(run, reportsBefore);
    else if (["research", "fix-portal"].includes(item.kind) && !failed && (!run.cleanExit || run.sawError))
      failed = "This run hit an error before finishing, so it isn't recorded as a confident result — re-run it to verify.";
    // pdf keeps its own gate (pdfRunOutcome), which also sees a run with no output.
    if (failed && item.kind !== "pdf") return await serverQueue.finish(item.id, { error: failed, answer: shown || undefined });
    if (!run.text) return await serverQueue.finish(item.id, { error: failed ?? "The CLI produced no output." });

    await serverQueue.answer(item.id, run.text, { tokens: run.tokens, costUsd: run.costUsd ?? undefined });
    if (WRITES_TRACKER.includes(item.kind)) await serverQueue.finish(item.id, await settle(item, run.text, run));
  } catch (e) {
    await serverQueue.finish(item.id, { error: e instanceof Error ? e.message : String(e) });
  } finally {
    clearInterval(beat);
  }
}

let busy = false;

export async function tick(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const { agent, items } = await serverQueue.view();
    for (const waiting of items.filter((i) => i.status === "answered").reverse()) {
      const item = await serverQueue.get(waiting.id);
      await whileWritingTracker(item.kind, async () => serverQueue.finish(item.id, await settle(item, item.answer ?? "")));
    }
    if (agent === TUNNEL_AGENT) return;
    const next = await serverQueue.claim(agent);
    if (next) await whileWritingTracker(next.kind, () => execute({ ...next, agent }, agent));
  } finally {
    busy = false;
  }
}
