import { callApi } from "@/lib/api-forward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const days = new URL(req.url).searchParams.get("days") ?? "7";
  const { envelope } = await callApi("GET", `/whats-new?days=${encodeURIComponent(days)}`);
  return Response.json(envelope.data ?? { offers: [], count: 0 });
}
