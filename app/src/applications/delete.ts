// delete.ts — removing one application from the tracker. The tracker CLI owns the change (lock, database, regenerated view).
import { ActionError } from "../lib/action-error.ts";
import { runScript } from "../lib/run-script.ts";

const TIMEOUT_MS = 30_000;

export async function deleteApplication(applicationNumber: number, dryRun: boolean) {
  const args = ["delete", "--num", String(applicationNumber), ...(dryRun ? ["--dry-run"] : [])];
  const run = await runScript("src/tracker/service.ts", args, { timeoutMs: TIMEOUT_MS });
  if (/No application numbered/i.test(run.stderr)) throw new ActionError(404, `no application numbered ${applicationNumber}`);
  if (run.timedOut) throw new ActionError(504, "delete timed out; the row may or may not have been removed", 5);
  // stderr may be a stack trace with server paths: it goes to the log, not to the caller.
  if (run.exitCode !== 0) throw new Error(`tracker delete exited ${run.exitCode}: ${run.stderr.trim()}`);
  const orphanReport = run.stderr.match(/orphaned[:—-]+\s*([^\n)]+)\)?\s*$/im)?.[1].trim() ?? null;
  return { dryRun, orphanReport };
}
