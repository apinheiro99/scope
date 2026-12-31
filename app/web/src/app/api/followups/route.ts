import { callApi } from "@/lib/api-forward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Default: a short list for the home card. `?full=1`: every entry with the cadence used.
export async function GET(req: Request) {
  const full = new URL(req.url).searchParams.get("full") === "1";
  const { envelope } = await callApi("GET", `/followups${full ? "?full=1" : ""}`);
  return Response.json(envelope.data ?? { available: false, metadata: null, entries: [] });
}
