/** Starts the AI queue worker with the web server (Next calls register once). */
const TICK_MS = 3_000;

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { tick } = await import("@/lib/queue/runner");
  const { serverQueue } = await import("@/lib/queue/server");
  let cleaned = false;
  setInterval(() => {
    // The API may still be starting: what the restart cut short is closed on the first tick that reaches it.
    void (async () => {
      if (!cleaned) {
        await serverQueue.interrupted();
        cleaned = true;
      }
      await tick();
    })().catch((e) => console.error(`[ai-queue] ${e instanceof Error ? e.message : String(e)}`));
  }, TICK_MS).unref();
}
