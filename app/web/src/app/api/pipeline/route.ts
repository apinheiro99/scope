import { loadApplications } from "@/lib/application-source";
import { loadInbox } from "@/lib/inbox-source";

export const runtime = "nodejs";
export const dynamic = "force-dynamic"; // always read fresh local files

// Exposes the user's pipeline (inbox + tracker) to the client so the assistant
// can resolve "all the Anthropic ones" to concrete postings CLIENT-SIDE — the
// model only ever emits a company name, never URLs (no hallucination, no tokens).
export async function GET(req: Request) {
  const applications = await loadApplications();
  if (!new URL(req.url).searchParams.has("inbox")) return Response.json({ applications });
  const { inbox, status } = await loadInbox();
  return Response.json({ inbox, inboxStatus: status, applications });
}
