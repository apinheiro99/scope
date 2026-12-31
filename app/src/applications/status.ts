// status.ts — the one owner of changing an application's status from the API. It delegates to the set-status CLI, which holds the
// tracker lock over the whole change, validates the state and writes the transition ledger, and turns its exit codes into refusals.
import { ActionError } from "../lib/action-error.ts";
import { runScript } from "../lib/run-script.ts";

const SET_STATUS = "src/cli/tracker/set-status.ts";
const TIMEOUT_MS = 30_000;
/** The CLI gives up on a busy tracker before the process is killed, so "busy" is reported as busy and not as a crash. */
const LOCK_WAIT_DEFAULT_MS = 10_000;
const LOCK_WAIT_CEILING_MS = TIMEOUT_MS - 5_000;

/** Exit codes of the tracker CLIs (CLI_EXIT in src/tracker/utils.mjs). Exit 1 is the caller's fault only for these reasons. */
const EXIT_TO_HTTP: Record<number, number> = { 2: 404, 3: 409, 4: 503 };
const CALLER_ERRORS = new Set(["usage", "invalid-state"]);

export type StatusSource = "web" | "set-status";
export type StatusChange = { status: string; changed: boolean; statusLogged: boolean };

function lockWaitMs(): number {
  const configured = Number(process.env.SCOPE_TRACKER_LOCK_TIMEOUT_MS);
  return Math.min(configured > 0 ? configured : LOCK_WAIT_DEFAULT_MS, LOCK_WAIT_CEILING_MS);
}

/** The CLI prints its JSON document last, on one line or indented; a diagnostic printed before it may contain braces of its own. */
export function parseCliJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith("{")) continue;
    for (const candidate of [lines.slice(i).join("\n"), lines[i]]) {
      try {
        return JSON.parse(candidate) as Record<string, unknown>;
      } catch {
        // not the document, keep looking
      }
    }
  }
  return null;
}

/** `applicationNumber` is the tracker number of GET /applications, never a report number. */
export async function changeApplicationStatus(applicationNumber: number, status: string, source: StatusSource): Promise<StatusChange> {
  const run = await runScript(SET_STATUS, ["--row", String(applicationNumber), status, "--source", source, "--json"], {
    timeoutMs: TIMEOUT_MS,
    env: { SCOPE_TRACKER_LOCK_TIMEOUT_MS: String(lockWaitMs()) },
  });
  const answer = parseCliJson(run.stdout);
  if (run.timedOut) throw new ActionError(504, "status update timed out; the change may or may not have been applied", 5);
  if (run.exitCode === 0 && answer) {
    return { status: String(answer.newStatus ?? status), changed: answer.changed === true, statusLogged: answer.statusLogged === true };
  }
  // Only the CLI's own message is safe to show: stderr may be a stack trace with server paths, so it goes to the log.
  if (typeof answer?.error !== "string") throw new Error(`set-status exited ${run.exitCode}: ${run.stderr.trim()}`);
  const httpStatus = run.exitCode === 1 ? (CALLER_ERRORS.has(String(answer.code)) ? 400 : 500) : (EXIT_TO_HTTP[run.exitCode ?? -1] ?? 500);
  throw new ActionError(httpStatus, answer.error, httpStatus === 503 ? 5 : undefined);
}
