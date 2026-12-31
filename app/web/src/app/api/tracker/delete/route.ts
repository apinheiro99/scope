import { badJson, forwardToApi, readJsonObject } from "@/lib/api-forward";
import { isTrackerWriting } from "@/lib/core/run-registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// `n` is the tracker row number. The run registry lives in this process, so the check for a running evaluation stays here.
export async function POST(req: Request) {
  const body = await readJsonObject(req);
  if (!body) return badJson();
  if (isTrackerWriting()) {
    return Response.json({ error: "An evaluation is updating your tracker right now — try again in a moment." }, { status: 409 });
  }
  return forwardToApi("DELETE", `/applications/${encodeURIComponent(String(body.n ?? ""))}`, { dryRun: !!body.dryRun });
}
