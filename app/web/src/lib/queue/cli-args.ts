/** The argv and time budget for each kind of AI work, per CLI. The tool limits are the safety boundary. */
import { claudeCliArgs } from "../claude-invocation.mjs";
import { JOB_KINDS } from "../ai-queue.ts";

type Spec = { args: (prompt: string) => string[]; streamArgs?: (prompt: string) => string[] };

const STREAM = ["--output-format", "stream-json", "--verbose", "--include-partial-messages"];

/** Kinds with their own tool policy. `prefill` and `cv-ingest` read local files only; `career-site` can only save postings. */
const PROPOSERS: Record<string, { allowed: string; disallowed: string; extra: string[] }> = {
  prefill: { allowed: "Read,Glob,Grep", disallowed: "Bash,Write,Edit,NotebookEdit,Task,WebFetch,WebSearch", extra: ["--strict-mcp-config"] },
  "cv-ingest": { allowed: "Read,Glob,Grep", disallowed: "Bash,Write,Edit,NotebookEdit,Task,WebFetch,WebSearch", extra: [] },
  discover: { allowed: "Read,WebFetch,WebSearch,Glob,Grep", disallowed: "Bash,Write,Edit,NotebookEdit,Task", extra: [] },
  // it reads an untrusted web page, so it gets no file access
  "career-site": { allowed: "WebFetch,mcp__scope__scope_add_posting", disallowed: "Read,Glob,Grep,Bash,Write,Edit,NotebookEdit,Task", extra: [] },
};

const TIMEOUT_MS: Record<string, number> = { pdf: 600_000, discover: 480_000, prefill: 300_000, "cv-ingest": 240_000 };

export const timeoutFor = (kind: string): number => TIMEOUT_MS[kind] ?? 285_000;

/** AI search on Codex runs read-only in an empty folder and leaves only its final answer in `resultFile`. */
export const codexSearchArgs = (prompt: string, resultFile: string): string[] => [
  "--ask-for-approval", "never", "--search", "exec", "--strict-config", "--ignore-user-config",
  "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check", "--output-last-message", resultFile, prompt,
];

export function cliArgs(kind: string, cliId: string, spec: Spec, prompt: string): string[] {
  if (cliId !== "claude") return (spec.streamArgs ?? spec.args)(prompt);
  const scope = PROPOSERS[kind];
  if (!scope && JOB_KINDS.includes(kind)) return claudeCliArgs({ kind, prompt });
  if (!scope) throw new Error(`no tool policy for the AI task "${kind}"`);
  return ["-p", prompt, ...STREAM, "--permission-mode", "acceptEdits", ...scope.extra, "--allowedTools", scope.allowed, "--disallowedTools", scope.disallowed];
}
