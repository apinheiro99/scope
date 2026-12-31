import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scopeRoot } from "@/lib/scope";
import { TUNNEL_AGENT } from "@/lib/ai-queue";
import { forwardFailure } from "@/lib/queue/failure";
import { queuedStream, runQueued } from "@/lib/queue/interactive";
import { readProjectFile } from "@/lib/queue/project-files";
import { remotePrompt } from "@/lib/queue/remote-prompt";
import { serverQueue } from "@/lib/queue/server";

// Parse a CV (pasted text or an uploaded PDF) into clean cv.md markdown with the
// agent picked for the AI queue — the web never ships a heavyweight parser. This route is a
// PROPOSER: it produces candidate markdown only; the actual write to cv.md happens
// via the existing POST /api/cv after the user confirms (propose-then-confirm).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Prefer the CANONICAL core mode (single source of truth — CLI + web parse CVs
// identically); fall back to the inline prompt until modes/cv-ingest.md lands
// (exactly how the explore route handles a missing discover.md).
function readCanonicalMode(): string | null {
  try {
    return fs.readFileSync(path.join(scopeRoot(), "modes", "cv-ingest.md"), "utf8");
  } catch {
    return null;
  }
}

function ingestPrompt(source: string): string {
  const mode = readCanonicalMode();
  if (mode) {
    return `${mode}\n\n--- HEADLESS OUTPUT CONTRACT (the SCOPE WEB is parsing your stream) ---\nFollow the mode above exactly. You are a PROPOSER running headless: emit ONLY the markdown between <<cv:start>> and <<cv:end>> (own lines, never in a code fence), then one <<cv:seed>>{...} line; or <<cv:error>>{"reason":"unreadable"} if you can't read it. Narrate one short line before <<cv:start>>.\n\n${source}`;
  }
  // Fallback mirrors the canonical CV markdown shape used by SCOPE.
  // project ships) so a web-parsed CV is the same shape as a hand-written one.
  return `You convert a person's CV into clean cv.md markdown that EXACTLY mirrors SCOPE's reference format.

FORMAT (match exactly; omit a section if the source lacks it; INVENT NOTHING):
\`# CV -- {Full Name}\`
then bold contact lines directly under the title (no "Contact" section):
\`**Location:** …\` / \`**Email:** …\` / \`**LinkedIn:** …\` / \`**Portfolio:** …\` / \`**GitHub:** …\`
\`## Professional Summary\` — a 2-4 line summary, only from facts present.
\`## Work Experience\` — each role as: \`### {Company} -- {Location}\`, then \`**{Job Title}**\` on its own line, then \`{Start}-{End or Present}\` on its own line, then bullet points (preserve EVERY quantified achievement verbatim).
\`## Projects\` — flat bullets: \`- **{Name}** ({type}) -- {what + hero metric}\`.
\`## Education\` — flat bullets: \`- {Degree}, {Institution} ({year})\`.
\`## Skills\` — grouped bullets: \`- **{Category}:** {comma list}\`.
Use \`--\` (double hyphen), NEVER an em dash (ATS rule). Preserve every company/title/date/metric. Clean, don't rewrite — it's THEIR CV.

OUTPUT PROTOCOL:
- You are a PROPOSER: do NOT write any file. Emit ONLY the markdown wrapped EXACTLY between a line \`<<cv:start>>\` and a line \`<<cv:end>>\` (each on its own line, never inside a code fence).
- After \`<<cv:end>>\`, emit ONE more line: \`<<cv:seed>>{"title":"<their current/target role>","roles":["<3-5 role keywords>"],"location":"<their location or 'Remote'>"}\`
- If the source is unreadable or empty, emit ONLY: \`<<cv:error>>{"reason":"unreadable"}\` and stop.
- Narrate one short line BEFORE \`<<cv:start>>\` (e.g. "Reading your CV…").

${source}`;
}

const TEXT_SRC = (t: string) => `SOURCE (the user's CV, pasted as text — convert it):\n"""\n${t.slice(0, 24000)}\n"""`;
const FILE_SRC = (p: string) => `SOURCE: the user's CV is the file at this local path — READ it with your file/Read tool, then convert it:\n${p}`;

export async function POST(req: Request) {
  const ctype = req.headers.get("content-type") || "";
  let agent: string;
  try {
    agent = (await serverQueue.view()).agent;
  } catch (e) {
    return forwardFailure(e);
  }
  let promptSource = "";
  let tempFile: string | null = null;

  try {
    if (ctype.includes("application/json")) {
      const body = (await req.json()) as { text?: string };
      const text = (body.text || "").trim();
      if (!text) return Response.json({ error: "empty cv text" }, { status: 400 });
      promptSource = TEXT_SRC(text);
    } else if (ctype.includes("multipart/form-data")) {
      const form = await req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) return Response.json({ error: "no file" }, { status: 400 });
      // Reading a PDF/DOCX from a path needs the CLI's file tool, which only Claude
      // is granted here. Tell non-Claude users plainly instead of failing opaquely.
      if (agent !== "claude" && /\.(pdf|docx)$/i.test(file.name)) {
        return Response.json({ error: "PDF upload needs Claude Code — paste your CV text instead." }, { status: 400 });
      }
      if (agent === TUNNEL_AGENT) {
        promptSource = TEXT_SRC(await file.text());
      } else {
        const ext = (file.name.match(/\.[a-z0-9]+$/i)?.[0] || ".pdf").toLowerCase();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-cv-"));
        tempFile = path.join(dir, `cv${ext}`); // outside the repo, basename-only
        fs.writeFileSync(tempFile, Buffer.from(await file.arrayBuffer()), { mode: 0o600 }); // PII → owner-only
        promptSource = FILE_SRC(tempFile);
      }
    } else {
      return Response.json({ error: "unsupported content-type" }, { status: 400 });
    }
  } catch {
    return Response.json({ error: "bad request" }, { status: 400 });
  }

  const prompt = ingestPrompt(promptSource);
  return queuedStream("text/plain; charset=utf-8", async (emit, signal) => {
    let emitted = false;
    try {
      const item = await runQueued(
        { kind: "cv-ingest", title: "Read my CV", page: "/cv", input: "cv", prompt, remotePrompt: remotePrompt("cv-ingest", prompt, readProjectFile) },
        {
          signal,
          onText: (chunk) => {
            emitted = true;
            emit(chunk);
          },
          onWait: (notice) => emit(`${notice}\n`),
        },
      );
      if (item.error && emitted) emit(`\n[${item.error}]`);
    } catch (e) {
      emit(`\n[${e instanceof Error ? e.message : String(e)}]`);
    } finally {
      if (tempFile) cleanupTemp(tempFile);
    }
    if (!emitted) emit("<<cv:error>>{\"reason\":\"no-output\"}");
  });
}

function cleanupTemp(file: string) {
  try {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}
