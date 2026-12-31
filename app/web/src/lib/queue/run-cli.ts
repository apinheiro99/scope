/** Runs one AI task on a CLI of this machine and reports it as steps and text. The only place SCOPE starts an agent. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCli } from "@/lib/clis";
import { scopeRoot } from "@/lib/scope";
import { spawnHeadlessCli } from "@/lib/spawn-cli.mjs";
import { accumulateTokens, isFatalGenericStderr } from "@/lib/run-cli-support.mjs";
import { cliArgs, codexSearchArgs, timeoutFor } from "./cli-args";

export type CliOutcome = { text: string; tokens: number; costUsd: number | null; sawError: string | null; cleanExit: boolean };
export type CliRun = { cliId: string; kind: string; prompt: string; signal: AbortSignal; onText: (chunk: string) => void; onStep: (kind: "tool" | "status", label: string) => void };

const KILL_GRACE_MS = 5_000;

/** null = it ran and gave something to judge. */
export function noOutputError(o: Pick<CliOutcome, "text" | "sawError" | "cleanExit">): string | null {
  if (o.text) return null;
  if (o.sawError) return o.sawError;
  return o.cleanExit
    ? "The CLI produced no output — is it installed and authenticated? (SCOPE is best on Claude Code.)"
    : "The CLI exited with an error — is it installed and authenticated?";
}

export function runCli({ cliId, kind, prompt, signal, onText, onStep }: CliRun): Promise<CliOutcome> {
  const outcome: CliOutcome = { text: "", tokens: 0, costUsd: null, sawError: null, cleanExit: false };
  const resolved = resolveCli(cliId);
  if (!resolved) return Promise.resolve({ ...outcome, sawError: `CLI '${cliId}' not found on this machine` });
  const { spec, binPath } = resolved;

  // Codex AI search: empty folder, its own process group, and only the final answer is read. Its console
  // transcript carries the whole prompt, so none of it is forwarded or logged.
  const isolated = kind === "discover" && cliId === "codex" ? fs.mkdtempSync(path.join(os.tmpdir(), "scope-codex-")) : null;
  const resultFile = isolated ? path.join(isolated, "final-response.txt") : "";
  const args = isolated ? codexSearchArgs(prompt, resultFile) : cliArgs(kind, cliId, spec, prompt);
  const group = isolated !== null && process.platform !== "win32";

  const child = spawnHeadlessCli(binPath, args, { cwd: isolated ?? scopeRoot(), env: process.env, detached: group });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  const emit = (chunk: string) => {
    outcome.text += chunk;
    onText(chunk);
  };
  const signalChild = (name: NodeJS.Signals) => {
    try {
      if (group && child.pid) process.kill(-child.pid, name);
      else child.kill(name);
    } catch {
      /* already gone */
    }
  };
  let forceKill: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    signalChild("SIGTERM");
    forceKill ??= setTimeout(() => signalChild("SIGKILL"), KILL_GRACE_MS);
  };
  const killer = setTimeout(stop, timeoutFor(kind));
  signal.addEventListener("abort", stop, { once: true });

  const parse = (line: string) => {
    const ev = spec.parseEvent?.(line);
    if (!ev) return;
    if (ev.text) emit(ev.text);
    if (ev.tool) onStep("tool", ev.tool);
    if (ev.status) onStep("status", ev.status);
    // Usage events are per turn, so they add up.
    outcome.tokens = accumulateTokens(outcome.tokens, ev);
    if (typeof ev.costUsd === "number") outcome.costUsd = ev.costUsd;
    if (ev.error) outcome.sawError = ev.error.slice(0, 200);
  };
  const isFatal = spec.stderrIsFatal ?? isFatalGenericStderr;
  const judge = (line: string) => {
    if (line.trim() && isFatal(line)) outcome.sawError = line.trim().slice(0, 200);
  };
  /** Both streams are judged by whole lines: a chunk can end in the middle of a word. */
  const byLine = (take: (line: string) => void) => {
    let buffer = "";
    return {
      push(chunk: string) {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        lines.forEach(take);
      },
      flush() {
        if (buffer) take(buffer);
        buffer = "";
      },
    };
  };
  const stdout = byLine((line) => parse(line.trim()));
  const stderr = byLine(judge);

  child.stdout.on("data", (chunk: string) => {
    if (isolated) return;
    if (spec.parseEvent) stdout.push(chunk);
    else emit(chunk);
  });
  child.stderr.on("data", (chunk: string) => {
    if (!isolated) stderr.push(chunk);
  });

  return new Promise((resolve) => {
    let settled = false;
    const settle = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      if (forceKill) clearTimeout(forceKill);
      signal.removeEventListener("abort", stop);
      stdout.flush();
      stderr.flush();
      if (isolated) {
        if (fs.existsSync(resultFile)) emit(fs.readFileSync(resultFile, "utf8").trim());
        if (code !== 0) console.error("[Codex AI search] exited without success", { exitCode: code });
        fs.rmSync(isolated, { recursive: true, force: true });
      }
      outcome.cleanExit = code === 0;
      resolve(outcome);
    };
    child.on("error", (e) => {
      outcome.sawError = e.message;
      settle(null);
    });
    child.on("close", settle);
  });
}
