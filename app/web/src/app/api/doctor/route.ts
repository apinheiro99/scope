import { callApi } from "@/lib/api-forward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const { envelope } = await callApi("GET", "/doctor");
  return Response.json(envelope.data ?? { available: false, onboardingNeeded: false, missing: [], warnings: [] });
}
