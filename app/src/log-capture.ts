// src/log-capture.ts — persists a process's raw stdout/stderr as canonical JSONL (Taiga SCOPE Story #325, Issue #324).
//
// Usage: node src/log-capture.ts <component> <service> -- <command> [args...]
//
// systemd units start their service through this wrapper instead of `StandardOutput=append:*.log`, so no raw text file
// is ever written: every output line of the child becomes one record (`stream`, `message`, redacted) in
// `<component>-YYYY-MM-DD.jsonl`, written by the canonical logger with its per-day rotation and size cap. The wrapper
// also applies the retention policy, because a pure capture component (e.g. the Next.js dev server) has no other owner
// to prune it. The child inherits SCOPE_LOG_STDOUT=0: its own structured lines are already in the same file, mirroring
// them to stdout would capture each one twice.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import { DEFAULT_POLICY, captureStream, createLogger, readLoggingPolicy } from "./logger.ts";
import { maintenanceFenceActive } from "./maintenance/state.ts";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;

async function retentionDays(): Promise<number> {
  if (maintenanceFenceActive()) return DEFAULT_POLICY.retentionDays; // the database file may be mid-restore: do not open it
  let db: DbDriver | undefined;
  try {
    const dbPath = runtimeDatabaseTarget();
    db = new DbDriver(dbPath);
    return (await readLoggingPolicy(db)).retentionDays;
  } catch {
    return DEFAULT_POLICY.retentionDays; // a missing table or a locked file must not stop the service
  } finally {
    await db?.close().catch(() => {});
  }
}

export async function main(argv: string[]): Promise<number> {
  const sep = argv.indexOf("--");
  const [component, service] = argv.slice(0, sep === -1 ? argv.length : sep);
  const command = sep === -1 ? [] : argv.slice(sep + 1);
  if (!component || !service || command.length === 0) {
    console.error("usage: node src/log-capture.ts <component> <service> -- <command> [args...]");
    return 2;
  }

  const logger = createLogger({ component, service, mirror: process.env.SCOPE_LOG_STDOUT === "1" }); // the container asks for the lines on stdout too
  const runId = `${component}-${Date.now().toString(36)}`;
  const prune = async () => void logger.prune(await retentionDays());
  await prune();
  const pruneTimer = setInterval(() => void prune(), PRUNE_EVERY_MS);
  pruneTimer.unref();

  const child = spawn(command[0], command.slice(1), { stdio: ["inherit", "pipe", "pipe"], env: { ...process.env, SCOPE_LOG_STDOUT: "0" } });
  const flushOut = captureStream(logger, runId, child.stdout, "stdout");
  const flushErr = captureStream(logger, runId, child.stderr, "stderr");
  logger.write({ runId, level: "INFO", event: "process.started", status: "started", message: `started ${command.join(" ")} (pid ${child.pid})`, metadata: { command } });
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => child.kill(sig));

  return await new Promise<number>((resolve) => {
    child.on("error", (err) => {
      logger.write({ runId, level: "ERROR", event: "process.failed", status: "failed", message: "could not start the command", error: err });
      resolve(127);
    });
    child.on("close", (code, signal) => {
      flushOut();
      flushErr();
      const exit = code ?? (signal ? 128 : 1);
      logger.write({ runId, level: exit === 0 ? "INFO" : "ERROR", event: "process.exited", status: exit === 0 ? "completed" : "failed", message: `exited (${signal ?? `code ${exit}`})`, metadata: { code, signal } });
      resolve(exit);
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
