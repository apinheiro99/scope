import assert from "node:assert/strict";
import { test } from "node:test";
import { cliArgs, timeoutFor } from "../../../web/src/lib/queue/cli-args.ts";
import { companySlug, parseEvaluation, trackerRow } from "../../../web/src/lib/queue/evaluation.ts";
import { remoteEvaluation, remotePrompt } from "../../../web/src/lib/queue/remote-prompt.ts";
import { parseVerdict, toJob } from "../../../web/src/lib/queue/job-view.ts";
import type { AiItem } from "../../../web/src/lib/ai-queue.ts";

const ANSWER = "COMPANY: Acme & Co\nROLE: Data\tEngineer\n## Block A\nGood fit.\nVERDICT: 4.2/5 — strong match";

test("a tunnel evaluation answer becomes a report and a 10 column tracker row", () => {
  const evaluation = parseEvaluation(ANSWER);
  assert.deepEqual(evaluation, { company: "Acme & Co", role: "Data Engineer", score: 4.2, reason: "strong match", report: "## Block A\nGood fit." });
  const columns = trackerRow(evaluation, { num: "007", today: "2026-12-27", url: "https://x.test/1\t2", postedAt: "nonsense" }).split("\t");
  assert.equal(columns.length, 10);
  assert.equal(columns[5], "4.2/5");
  assert.equal(columns[7], "[007](reports/007-acme-co-2026-12-27.md)");
  assert.equal(columns[9], "https://x.test/1 2\n");
});

test("an answer without company, role, verdict or report is refused", () => {
  assert.throws(() => parseEvaluation("ROLE: x\nbody\nVERDICT: 3/5"), /COMPANY/);
  assert.throws(() => parseEvaluation("COMPANY: a\nROLE: b\nVERDICT: 3/5"), /no report/);
  assert.equal(companySlug("***"), "company");
});

test("the remote task carries the files that exist, and a kind that needs this machine has none", () => {
  const read = (name: string) => (name === "cv.md" ? "my resume" : null);
  const text = remotePrompt("evaluate", remoteEvaluation("https://x.test/1", "2026-12-27"), read) ?? "";
  assert.match(text, /--- FILE cv\.md ---\nmy resume/);
  assert.doesNotMatch(text, /FILE modes\/oferta\.md ---/);
  assert.match(text, /Posting URL: https:\/\/x\.test\/1/);
  assert.match(remotePrompt("prefill", "fill these fields", read) ?? "", /Never submit an application/);
  assert.equal(remotePrompt("fix-portal", "fix it", read), null);
});

test("a career page task can save postings and read web pages, never files", () => {
  const args = cliArgs("career-site", "claude", { args: () => [] }, "p");
  assert.equal(args[args.indexOf("--allowedTools") + 1], "WebFetch,mcp__scope__scope_add_posting");
  assert.match(args[args.indexOf("--disallowedTools") + 1], /Read,.*Bash,Write/);
});

test("each kind keeps its tool policy and an unknown one is refused", () => {
  const spec = { args: (prompt: string) => ["exec", prompt] };
  assert.deepEqual(cliArgs("evaluate", "codex", spec, "p"), ["exec", "p"]);
  const prefill = cliArgs("prefill", "claude", spec, "p");
  assert.match(prefill[prefill.indexOf("--disallowedTools") + 1], /Bash,Write,Edit/);
  assert.throws(() => cliArgs("anything", "claude", spec, "p"), /no tool policy/);
  assert.equal(timeoutFor("pdf"), 600_000);
});

const item = (over: Partial<AiItem>): AiItem => ({
  id: 1, ref: "j1", kind: "evaluate", title: "Acme", subtitle: null, page: null, batchId: null, input: "u",
  status: "waiting", agent: null, steps: [], answer: null, error: null, tokens: null, costUsd: null,
  createdAt: "2026-12-27T10:00:00.000Z", finishedAt: null, ...over,
} as AiItem);

test("a waiting item says who it waits for", () => {
  const job = toJob(item({}), "chatgpt-tunnel");
  assert.equal(job.status, "running");
  assert.equal(job.waiting, true);
  assert.equal(job.steps.at(-1)?.label, "Waiting for ChatGPT");
  assert.equal(toJob(item({}), "codex").steps.at(-1)?.label, "Waiting in the queue");
});

test("finished and failed items show their result or their reason", () => {
  const done = toJob(item({ status: "done", answer: ANSWER, tokens: 10, finishedAt: "2026-12-27T10:01:00.000Z" }), "claude");
  assert.equal(done.result?.score, 4.2);
  assert.deepEqual(done.cost, { tokens: 10, usd: undefined });
  const failed = toJob(item({ status: "failed", error: "no CLI" }), "claude");
  assert.equal(failed.status, "error");
  assert.equal(failed.steps.at(-1)?.label, "no CLI");
  assert.equal(parseVerdict("no score here").score, null);
});
