// A stored resume (markdown) as a PDF that can be attached to an application.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { UploadFile } from "../browser/catalog.ts";
import { ResumeError, type ResumeStore } from "./resume-store.ts";

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const inline = (text: string) =>
  escape(text)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+|mailto:[^)\s]+)\)/g, '<a href="$2">$1</a>');

/** A plain printable page: headings, bullet lists, rules and paragraphs, which is what a resume is written with. */
export function resumeHtml(markdown: string): string {
  const out: string[] = [];
  let listed = false;
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim();
    const item = /^[-*+]\s+(.*)$/.exec(line);
    if (!!item !== listed) out.push(item ? "<ul>" : "</ul>");
    listed = !!item;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (item) out.push(`<li>${inline(item[1])}</li>`);
    else if (heading) out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
    else if (/^(-{3,}|\*{3,})$/.test(line)) out.push("<hr>");
    else if (line) out.push(`<p>${inline(line)}</p>`);
  }
  if (listed) out.push("</ul>");
  return `<!doctype html><meta charset="utf-8"><title>Resume</title><style>
body{font:10.5pt/1.4 Arial,Helvetica,sans-serif;color:#111;margin:0}h1{font-size:18pt;margin:0 0 4pt}
h2{font-size:12pt;border-bottom:1px solid #999;margin:12pt 0 4pt}h3{font-size:11pt;margin:8pt 0 2pt}p{margin:3pt 0}ul{margin:3pt 0;padding-left:16pt}
</style><body>${out.join("\n")}</body>`;
}

export async function renderResumePdf(markdown: string): Promise<Buffer> {
  // Loaded by address: the CV renderer is not part of the type-checked program.
  const { renderHtmlToPdf } = await import(new URL("../cv/pdf.ts", import.meta.url).href);
  const dir = await mkdtemp(path.join(tmpdir(), "resume-pdf-"));
  try {
    const output = path.join(dir, "resume.pdf");
    await renderHtmlToPdf(resumeHtml(markdown), output, { format: "a4", baseDir: dir });
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A stored resume, the active one without an id. The file name does not say which one: the employer sees it. */
export async function resumeUpload(store: ResumeStore, id?: number): Promise<UploadFile> {
  const resume = id === undefined ? await store.active() : await store.get(id);
  if (!resume) throw new ResumeError("not_found", "there is no active resume");
  return { name: "resume.pdf", mimeType: "application/pdf", base64: (await renderResumePdf(resume.content)).toString("base64") };
}
