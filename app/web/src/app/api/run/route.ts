import fs from "node:fs";
import path from "node:path";
import { loadInbox } from "@/lib/inbox-source";
import { scopeRoot, readMemory, findReportFile } from "@/lib/scope";
import { loadApplications } from "@/lib/application-source";
import { resolvePdfPaths } from "@/lib/pdf-paths.mjs";
import { buildPrompt, isShellSafeCompanyName } from "@/lib/run-prompts.mjs";
import { systemDay } from "@/lib/system-clock";
import { forwardFailure } from "@/lib/queue/failure";
import { readProjectFile } from "@/lib/queue/project-files";
import { remoteEvaluation, remotePrompt } from "@/lib/queue/remote-prompt";
import { serverQueue } from "@/lib/queue/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = { ref?: string; kind?: string; input?: string; title?: string; subtitle?: string; page?: string; batchId?: string };

/** Adds the task to the AI queue; the worker (or ChatGPT through the tunnel) does it in its turn. */
export async function POST(req: Request) {
  let body: Body;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "bad json" }), { status: 400 });
  }
  const { kind = "evaluate", input, ref, title, subtitle, page, batchId } = body;
  if (!input || !ref || !title) {
    return new Response(JSON.stringify({ error: "input, ref and title required" }), { status: 400 });
  }

  // These run the REAL core (modes/scripts), not just data — fail clearly if the
  // root is incomplete instead of faking it.
  const needsScript: Record<string, string> = { evaluate: "modes/oferta.md", "fix-portal": "scripts/validation/verify-portals.mjs", pdf: "src/cv/pdf.ts" };
  const required = needsScript[kind];
  if (required && !fs.existsSync(path.join(scopeRoot(), required))) {
    return new Response(
      JSON.stringify({
        error: `This needs a complete SCOPE checkout (${required}). SCOPE_APP_ROOT has data only — point it at a full checkout.`,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  // fix-portal's prompt puts this straight into a shell command the agent runs, and
  // a company name can arrive from a public ATS listing rather than the user's own
  // typing. Refuse rather than sanitize: a silently rewritten name would repair the
  // wrong portal.
  if (kind === "fix-portal" && !isShellSafeCompanyName(input)) {
    return new Response(
      JSON.stringify({ error: "That company name has characters I can't safely pass to the portal checker — rename it in portals.yml first." }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  // An A–F score is meaningless without a CV to score against — the CLI would
  // hallucinate a fit narrative and still emit a VERDICT. Require cv.md first.
  if ((kind === "evaluate" || kind === "pdf") && !fs.existsSync(path.join(process.env.SCOPE_PRIVATE_DIR || scopeRoot(), "cv.md"))) {
    return new Response(
      JSON.stringify({ error: "Add your CV first so I can score this against you — drop it on the home page." }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  const today = systemDay();
  let report: string | null = null;
  if (kind === "pdf") {
    const applications = await loadApplications();
    const found = resolvePdfPaths(input, today, scopeRoot(), (n: string) => findReportFile(n, applications));
    if (!found.ok) {
      return new Response(JSON.stringify({ error: found.error }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    report = findReportFile(input, applications);
  }

  // Resolve the posting date HERE rather than asking the agent for it. The
  // scanner already wrote it from the provider's own `offer.postedAt`, so this
  // copies a recorded value instead of inviting a guess — and modes/oferta.md is
  // explicit that a guessed date is worse than an absent one (the POSTED column
  // renders absent as `—`, a wrong date as a fresh req). Unknown URL → undefined
  // → the prompt writes no segment at all.
  const postedAt =
    kind === "evaluate"
      ? (await loadInbox()).inbox.find((j) => j.url === input)?.postedAt
      : undefined;
  const memory = readMemory();
  const prompt = buildPrompt({ kind, input, memory, today, postedAt });
  const notes = memory.trim() ? `\n\nDurable notes about the user:\n${memory.trim()}` : "";
  const reportFile = report ? [path.relative(process.env.SCOPE_PRIVATE_DIR || scopeRoot(), report)] : [];
  const remote = kind === "evaluate" ? remoteEvaluation(input, today) + notes : prompt;

  try {
    const item = await serverQueue.enqueue({
      ref,
      kind,
      title,
      subtitle,
      page,
      batchId,
      input,
      prompt,
      remotePrompt: remotePrompt(kind, remote, readProjectFile, reportFile),
    });
    return Response.json({ id: item.id, ref: item.ref });
  } catch (e) {
    return forwardFailure(e);
  }
}
