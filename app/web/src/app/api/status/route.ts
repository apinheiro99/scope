import { badJson, forwardToApi, readJsonObject } from "@/lib/api-forward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// `n` is the tracker row number.
export async function POST(req: Request) {
  const body = await readJsonObject(req);
  if (!body) return badJson();
  return forwardToApi("PATCH", `/applications/${encodeURIComponent(String(body.n ?? ""))}/status`, { status: body.status });
}
