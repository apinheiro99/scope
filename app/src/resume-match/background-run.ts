// Starts the ranking stage right after a resume change instead of waiting for its schedule. One process at a time; a
// request that arrives during a run starts one more when it ends, so the last change is always picked up.
import { spawn } from "node:child_process";
import path from "node:path";

const APP_ROOT = path.resolve(import.meta.dirname, "../..");

export class BackgroundRanking {
  private running = false;
  private requested = false;

  request = (): void => {
    if (this.running) { this.requested = true; return; }
    this.running = true;
    this.requested = false;
    const child = spawn(process.execPath, ["src/opportunity-ranking.ts"], { cwd: APP_ROOT, stdio: ["ignore", "ignore", "inherit"] });
    child.once("error", (error) => { console.error("ranking could not start:", error.message); this.finish(); });
    child.once("exit", this.finish);
  };

  private finish = (): void => {
    this.running = false;
    if (this.requested) this.request();
  };
}

/** How long the resume must be left alone before an edit is scored. */
export const EDIT_QUIET_MS = 60_000;

/** Runs `request` once, `ms` after the last call. */
export function afterQuiet(request: () => void, ms: number = EDIT_QUIET_MS): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    clearTimeout(timer);
    timer = setTimeout(request, ms);
  };
}
