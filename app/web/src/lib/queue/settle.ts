/** What SCOPE does with an evaluation or a CV once an agent has answered, the same for every agent. */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { scopeRoot, findReportFile } from "@/lib/scope";
import { loadApplications } from "@/lib/application-source";
import { loadInbox } from "@/lib/inbox-source";
import { resolvePdfPaths } from "@/lib/pdf-paths.mjs";
import { pdfRunOutcome, renderAndMarkPdf, writeCvHtml } from "@/lib/pdf-render.mjs";
import { createCvEnvelopeFilter } from "@/lib/cv-envelope.mjs";
import { hasNewCompletedReport } from "@/lib/run-cli-support.mjs";
import { systemDay } from "@/lib/system-clock";
import { TUNNEL_AGENT, type AiItem } from "@/lib/ai-queue";
import { parseEvaluation, reportName, trackerRow } from "./evaluation";
import { noOutputError, type CliOutcome } from "./run-cli";

export type Settled = { error?: string; answer?: string };

const privateHome = () => process.env.SCOPE_PRIVATE_DIR || scopeRoot();
const reportsDir = () => path.join(privateHome(), "reports");
export const reportEntries = (): string[] => (fs.existsSync(reportsDir()) ? fs.readdirSync(reportsDir()) : []);

const script = (name: string, ...args: string[]) =>
  promisify(execFile)(process.execPath, [path.join(scopeRoot(), name), ...args], { cwd: scopeRoot(), env: process.env });

/** The CLI agent writes the report itself: only check that it really did. */
export function checkEvaluationRun(run: CliOutcome, reportsBefore: string[]): string | null {
  const failed = noOutputError(run);
  if (failed) return failed;
  if (!hasNewCompletedReport(reportsBefore, reportEntries())) return "This evaluation didn't save a report, so it's not in your tracker. Full evaluation is verified on Claude Code.";
  if (!run.cleanExit || run.sawError) return "This run hit an error before finishing, so it isn't recorded as a confident result — re-run it to verify.";
  return null;
}

/** ChatGPT cannot write on this machine: SCOPE saves its evaluation the way a CLI run would. */
async function saveEvaluation(url: string, answer: string): Promise<Settled> {
  const evaluation = parseEvaluation(answer);
  const today = systemDay();
  const num = (await script("src/reports/reserve-number.mjs")).stdout.trim();
  const postedAt = (await loadInbox()).inbox.find((j) => j.url === url)?.postedAt;
  const additions = path.join(scopeRoot(), "batch", "tracker-additions");
  fs.mkdirSync(reportsDir(), { recursive: true });
  fs.mkdirSync(additions, { recursive: true });
  const name = reportName(num, evaluation.company, today);
  fs.writeFileSync(path.join(reportsDir(), name), `${evaluation.report}\n`);
  fs.writeFileSync(path.join(additions, name.replace(`-${today}.md`, ".tsv")), trackerRow(evaluation, { num, today, url, postedAt }));
  await script("src/reports/reserve-number.mjs", "--release", num);
  await script("src/tracker/merge.mjs");
  return { answer: `${evaluation.report}\n\nVERDICT: ${evaluation.score}/5 — ${evaluation.reason}` };
}

async function renderCv(input: string, answer: string, run?: CliOutcome): Promise<Settled> {
  const filter = createCvEnvelopeFilter();
  const visible = filter.push(answer) + filter.flush();
  const envelope = filter.result();
  const applications = await loadApplications();
  const found = resolvePdfPaths(input, systemDay(), scopeRoot(), (n: string) => findReportFile(n, applications));
  if (!found.ok) return { error: found.error, answer: visible };
  const outcome = pdfRunOutcome({
    envelope,
    noOutputMessage: run ? noOutputError(run) : null,
    sawError: Boolean(run?.sawError),
    cleanExit: run?.cleanExit ?? true,
    hasPaths: true,
  });
  if (!outcome.ok || envelope.ok !== true) return { error: outcome.ok ? "no CV in the answer" : outcome.message, answer: visible };
  const written = writeCvHtml({ pdfPaths: found.paths, html: envelope.html });
  if (!written.ok) return { error: written.error, answer: visible };
  const rendered = await renderAndMarkPdf({ spawnFn: spawn, execPath: process.execPath, root: scopeRoot(), pdfPaths: found.paths, format: envelope.format, reportNum: input });
  if (rendered.kind === "render-failed") return { error: rendered.error, answer: visible };
  const warnings = [...envelope.warnings, ...rendered.warnings].map((w) => `⚠️ ${w}\n`).join("");
  return { answer: `${visible}${warnings}` };
}

/** `run` is absent for an answer that came through the tunnel. */
export async function settle(item: Pick<AiItem, "kind" | "input" | "agent">, answer: string, run?: CliOutcome): Promise<Settled> {
  try {
    if (item.kind === "pdf") return await renderCv(item.input, answer, run);
    if (item.agent === TUNNEL_AGENT) return await saveEvaluation(item.input, answer);
    return {};
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}
