import fs from "node:fs";
import path from "node:path";
import { resolveCli } from "@/lib/clis";
import { scopeRoot, readMemory } from "@/lib/scope";
import { assembleDedupContext } from "@/lib/core/discover";
import { supportsSafeCodexExec } from "@/lib/queue/codex-safe";
import { forwardFailure } from "@/lib/queue/failure";
import { queuedStream, runQueued } from "@/lib/queue/interactive";
import { readProjectFile } from "@/lib/queue/project-files";
import { remotePrompt } from "@/lib/queue/remote-prompt";
import { serverQueue } from "@/lib/queue/server";

// AI search takes modes/discover.md to the agent picked for the AI queue. The agent
// is a PROPOSER: Write/Edit/Bash are disabled so it structurally cannot persist; the only writes happen when the user later ADDs a candidate.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const OUTPUT_CONTRACT = `

--- OUTPUT CONTRACT (the SCOPE WEB is parsing your stream) ---
Follow modes/discover.md exactly. You are running headless for the web:
- You are a PROPOSER — never write a file (Write/Edit/Bash are disabled).
- Emit each candidate as ONE line, never inside a code fence:
  <<offer:{"url":"…","title":"…","company":"…","location":"…","source":"ai-search","why":"…","postedHint":"…","ats":"…","verification":"unconfirmed"}>>
  Valid JSON, one per line, the moment you're confident — stream them as you go.
- Between envelopes, narrate briefly (plain text) what you're searching — shown live as your reasoning.
- Be frugal (~3–6 searches, stop at a strong set). EVERY candidate is UNVERIFIED.
- Be a GENEROUS FINDER, not a judge: when a constraint (location, seniority, stage) can't be confirmed from the shallow signal, INCLUDE + flag the uncertainty in "why" — don't discard. NEVER score or judge fit; the A–F evaluation does that later, with the full JD.
- DEDUP: skip anything already known below; don't re-propose the user's existing companies.
`;

export async function POST(req: Request) {
  let body: { query?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const query = (body.query || "").trim();
  if (!query) return Response.json({ error: "query required" }, { status: 400 });

  // Read the CANONICAL mode at request time — single source of truth, never a
  // homegrown prompt. Missing (older core) → graceful 400 so the Scan tab stays usable.
  let mode: string;
  try {
    mode = fs.readFileSync(path.join(scopeRoot(), "modes", "discover.md"), "utf8");
  } catch {
    return Response.json({ code: "MODE_MISSING", error: "AI search needs a newer SCOPE — update to enable it." }, { status: 400 });
  }

  const { lines } = await assembleDedupContext();
  const memory = readMemory();
  const memoryLine = memory.trim() ? `\n\nWHAT YOU KNOW ABOUT THE USER (persistent memory):\n${memory.trim()}` : "";
  const knownBlock = lines.length ? `\n\n--- ALREADY KNOWN (dedup — do NOT propose these) ---\n${lines.join("\n")}` : "";
  const prompt = `${mode}${OUTPUT_CONTRACT}${memoryLine}${knownBlock}\n\n--- USER INTENT ---\n${query}\n`;

  let agent: string;
  try {
    agent = (await serverQueue.view()).agent;
  } catch (e) {
    return forwardFailure(e);
  }
  const codex = agent === "codex" ? resolveCli(agent) : null;
  if (codex && !(await supportsSafeCodexExec(codex.binPath))) {
    return Response.json(
      {
        code: "CODEX_UNSUPPORTED",
        error:
          "Codex CLI does not support the required read-only execution flags. Update Codex and try again.",
      },
      { status: 400 },
    );
  }

  return queuedStream("text/plain; charset=utf-8", async (emit, signal) => {
    try {
      const item = await runQueued(
        { kind: "discover", title: "AI search", page: "/explore", input: query, prompt, remotePrompt: remotePrompt("discover", prompt, readProjectFile) },
        { signal, onText: emit, onWait: (notice) => emit(`${notice}\n`) },
      );
      if (item.error) emit(`\n[${item.error}]`);
    } catch (e) {
      emit(`\n[${e instanceof Error ? e.message : String(e)}]`);
    }
  });
}
