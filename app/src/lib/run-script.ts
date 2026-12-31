// run-script.ts — runs one of SCOPE's own CLIs from the app root and returns what it printed. Callers decide what an exit code means.
import { execFile } from "node:child_process";
import path from "node:path";

const APP_ROOT = path.resolve(import.meta.dirname, "../..");

export type ScriptRun = { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string };

export function runScript(script: string, args: string[], opts: { timeoutMs: number; env?: NodeJS.ProcessEnv }): Promise<ScriptRun> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(APP_ROOT, script), ...args],
      { cwd: APP_ROOT, timeout: opts.timeoutMs, env: { ...process.env, ...opts.env }, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === "number" ? error.code : null) : 0;
        resolve({ exitCode, timedOut: error?.killed === true, stdout, stderr });
      },
    );
  });
}
