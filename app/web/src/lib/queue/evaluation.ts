/** Turns the evaluation ChatGPT answered with into what a CLI run writes itself: the report and the tracker row. */
export type Evaluation = { company: string; role: string; score: number; reason: string; report: string };

const field = (answer: string, name: string) => answer.match(new RegExp(`^\\s*${name}:\\s*(.+)$`, "im"))?.[1] ?? "";
/** One TSV cell: no tab or newline may open another column or row. */
const cell = (value: string) => value.replace(/[\t\r\n]+/g, " ").trim().slice(0, 200);

export function parseEvaluation(answer: string): Evaluation {
  const company = cell(field(answer, "COMPANY"));
  const role = cell(field(answer, "ROLE"));
  const verdict = [...answer.matchAll(/^\s*VERDICT:\s*([0-5](?:\.\d+)?)\s*\/\s*5\s*(?:[—–-]\s*(.*))?$/gim)].at(-1);
  if (!company || !role || !verdict) throw new Error("The answer needs a COMPANY: line, a ROLE: line and a final VERDICT: x/5 line.");
  const report = answer.replace(/^\s*(COMPANY|ROLE):.*$/gim, "").replace(/^\s*VERDICT:.*$/gim, "").trim();
  if (!report) throw new Error("The answer has no report between ROLE and VERDICT.");
  return { company, role, score: Number(verdict[1]), reason: cell(verdict[2] ?? ""), report };
}

export const companySlug = (company: string): string =>
  company.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "company";

export const reportName = (num: string, company: string, today: string): string => `${num}-${companySlug(company)}-${today}.md`;

/** The 10 columns batch/tracker-additions takes (lib/run-prompts.mjs says the same to a CLI). */
export function trackerRow(e: Evaluation, at: { num: string; today: string; url: string; postedAt?: string }): string {
  const posted = /^20\d{2}-\d{2}-\d{2}$/.test(at.postedAt ?? "") ? `; posted: ${at.postedAt}` : "";
  const link = `[${at.num}](reports/${reportName(at.num, e.company, at.today)})`;
  return [at.num, at.today, e.company, e.role, "Evaluated", `${e.score}/5`, "❌", link, `${e.reason}${posted}`, cell(at.url)].join("\t") + "\n";
}
