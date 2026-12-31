import { badJson, forwardToApi, readJsonObject } from "@/lib/api-forward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const body = await readJsonObject(req);
  if (!body) return badJson();
  return forwardToApi("POST", "/followups", body);
}

export async function DELETE(req: Request) {
  const body = await readJsonObject(req);
  if (!body) return badJson();
  return forwardToApi("DELETE", `/followups/${encodeURIComponent(String(body.num ?? ""))}`);
}
