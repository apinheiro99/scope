import { badJson, callApi, forwardToApi, readJsonObject } from "@/lib/api-forward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const { status, envelope } = await callApi("GET", "/followups/cadence");
  if (envelope.status === "ok") return Response.json(envelope.data);
  return Response.json({ error: envelope.reason }, { status });
}

export async function POST(req: Request) {
  const body = await readJsonObject(req);
  if (!body) return badJson();
  return forwardToApi("PATCH", "/followups/cadence", body);
}
