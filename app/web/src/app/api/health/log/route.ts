import { callApi } from "@/lib/api-forward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const component = searchParams.get("component") ?? "";
  const runId = searchParams.get("runId");
  const { status, envelope } = await callApi("GET", `/logs/${encodeURIComponent(component)}${runId ? `?runId=${encodeURIComponent(runId)}` : ""}`);
  return Response.json(envelope, { status });
}
