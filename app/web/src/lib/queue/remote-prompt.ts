/**
 * What ChatGPT receives through the tunnel. It cannot read this machine's files or run its programs, so the files the
 * task names travel with it, and SCOPE saves the result itself (evaluation.ts).
 */
export type ReadProjectFile = (relative: string) => string | null;

const FILES: Record<string, string[]> = {
  evaluate: ["modes/_shared.md", "modes/oferta.md", "modes/_profile.md", "cv.md", "config/profile.yml"],
  pdf: ["modes/pdf.md", "cv.md", "config/profile.yml", "templates/cv-template.html"],
  research: ["cv.md", "config/profile.yml"],
  discover: [],
  prefill: ["cv.md", "config/profile.yml"],
  "cv-ingest": [],
};

const PREFACE = "You are working for SCOPE through its MCP tools. You cannot read files or run commands on the person's machine: what the task needs is included below. Where it says to read a file, use the included copy. Never submit an application: the person does that.";

/** The evaluation task for an agent that cannot save: SCOPE writes the report and the tracker row from this answer. */
export function remoteEvaluation(url: string, today: string): string {
  return `Run the OFFICIAL SCOPE job evaluation. Today is ${today}. Follow modes/oferta.md (blocks A-F, G posting legitimacy and the Machine Summary) with the person in cv.md, config/profile.yml and modes/_profile.md. Open the posting and mark the report header "Verification: unconfirmed (batch mode)". Never submit an application or contact anyone. Do not save anything: SCOPE saves your answer.

Answer in exactly this shape:
COMPANY: <company name>
ROLE: <role title>
<the full report in markdown>
VERDICT: <score>/5 — <reason in 12 words or fewer>

Posting URL: ${url}`;
}

/** null = this kind cannot be done remotely. */
export function remotePrompt(kind: string, task: string, read: ReadProjectFile, extraFiles: string[] = []): string | null {
  const files = FILES[kind];
  if (!files) return null;
  const included = [...files, ...extraFiles].flatMap((name) => {
    const text = read(name);
    return text === null ? [] : [`\n--- FILE ${name} ---\n${text}`];
  });
  return `${PREFACE}\n\n${task}\n${included.join("\n")}`;
}
