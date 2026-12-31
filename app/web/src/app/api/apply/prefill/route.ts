import { readMemory } from "@/lib/scope";
import { getSession } from "@/lib/apply/session";
import type { AiItem } from "@/lib/ai-queue";
import { queuedStream, runQueued } from "@/lib/queue/interactive";
import { readProjectFile } from "@/lib/queue/project-files";
import { remotePrompt } from "@/lib/queue/remote-prompt";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Pull a JSON object out of an LLM's text answer, tolerating code fences,
 * trailing prose, and — crucially — TRUNCATION (the planner getting killed
 * mid-output on a big form). When the object is incomplete we salvage the
 * largest valid prefix so the fields that DID finish still come through.
 */
function extractJsonObject(text: string): { obj: Record<string, unknown> | null; truncated: boolean } {
  const s = text.replace(/```(?:json)?/gi, "");
  const start = s.indexOf("{");
  if (start === -1) return { obj: null, truncated: false };

  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end !== -1) {
    try {
      return { obj: JSON.parse(s.slice(start, end + 1)) as Record<string, unknown>, truncated: false };
    } catch {
      /* malformed even though balanced — fall through to salvage */
    }
  }

  // Truncated / unbalanced: walk back from successive commas, close the JSON,
  // and parse the largest prefix that is valid.
  const frag = s.slice(start);
  const open = (frag.match(/{/g) || []).length;
  const close = (frag.match(/}/g) || []).length;
  const pad = "}".repeat(Math.max(0, open - close));
  for (let tryEnd = frag.length; tryEnd > 1; ) {
    const cand = frag.slice(0, tryEnd).replace(/,\s*$/, "") + pad;
    try {
      return { obj: JSON.parse(cand) as Record<string, unknown>, truncated: true };
    } catch {
      const prevComma = frag.lastIndexOf(",", tryEnd - 1);
      if (prevComma <= start) break;
      tryEnd = prevComma;
    }
  }
  return { obj: null, truncated: true };
}

// AI pre-fill (STREAMING NDJSON). The agent picked for the AI queue (a PLANNER — no
// browser access) drafts an answer per field from cv.md / profile / the job's
// report. We stream a live diagnostic log of every step (queue, parse outcome) so a stuck/empty prefill is observable on the
// page AND printed as `[apply-prefill]` lines on the server's stdout, which the log-capture wrapper of the web unit
// persists as canonical JSONL (Taiga Issue #324: no route owns a log file of its own).
export async function POST(req: Request) {
  let body: { sessionId?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const { sessionId } = body;
  const t0 = Date.now();

  return queuedStream("application/x-ndjson", async (write, signal) => {
    const emit = (obj: unknown) => write(JSON.stringify(obj) + "\n");
    const log = (m: string) => {
      const el = Date.now() - t0;
      emit({ t: "log", m, el });
      console.log(`[apply-prefill] [+${(el / 1000).toFixed(1)}s] ${m}`);
    };
    const fail = (m: string, raw?: string) => {
      log(`ERROR: ${m}`);
      emit({ t: "error", m, raw });
    };
    console.log(`[apply-prefill] start session=${sessionId}`);

    const s = sessionId ? getSession(sessionId) : undefined;
    if (!s) return fail("apply session not found (it may have expired)");
    const fieldsList = s.fields
      .map((f) => `${f.id}\t${f.type}${f.required ? "*" : ""}\t${f.label}${f.options ? `\t[options: ${f.options.join(" | ")}]` : ""}`)
      .join("\n");
    const mem = readMemory().trim();
    const prompt = `You are pre-filling a job application for the user (company/role: ${s.title}). Read cv.md and config/profile.yml; if a matching report for this company exists in reports/, read it too. Ground EVERY answer in the REAL candidate — never invent facts.${mem ? `\n\nDurable notes about the user:\n${mem}` : ""}

FIELDS (id ⇥ type ⇥ label ⇥ options):
${fieldsList}

For each field give the best answer:
- identity/contact (name, email, phone, github, linkedin, location) → from profile/cv.
- free-text (Why us?, cover-letter, "most impactful thing you've built", etc.) → a concise, honest, concrete answer in the candidate's own voice (no buzzwords, active voice, real metrics only). Keep each under ~120 words.
- select/radio → choose the best-matching option using the EXACT option text from the list.
- NEVER fill legal / visa / work-authorization / salary / demographic / sensitive fields → set needs_confirmation:true and value:"".

Output ONLY a compact JSON object mapping each field id → {"value": "...", "needs_confirmation": boolean}. No prose, no markdown, no code fence.`;

      log(`Form: "${s.title}" · ${s.fields.length} fields · prompt ${prompt.length} chars · memory ${mem.length} chars`);
      let result: AiItem;
      try {
        result = await runQueued(
          { kind: "prefill", title: `Pre-fill: ${s.title}`, page: "/apply", input: sessionId ?? "", prompt, remotePrompt: remotePrompt("prefill", prompt, readProjectFile) },
          { signal, onText: () => undefined, onWait: log },
        );
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
      const answer = result.answer ?? "";
      log(`Planner finished · ${answer.length} chars total`);
      if (!answer.trim()) return fail(result.error ?? "planner produced no output (check the CLI works in this folder)");

      const { obj, truncated } = extractJsonObject(answer);
      if (!obj) return fail("couldn't parse the planner's answer as JSON", answer.slice(-300));
      const count = Object.keys(obj).length;
      log(`Parsed ${count} answers${truncated ? " (RECOVERED from truncated output — some fields may be missing)" : ""}`);
      emit({ t: "done", answers: obj, truncated, count });
  });
}
