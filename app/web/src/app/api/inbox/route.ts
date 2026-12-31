import { loadInbox } from "@/lib/inbox-source";
import { viewInbox, type InboxQuery } from "@/lib/inbox-view";

export const dynamic = "force-dynamic";

// POST: the query carries the browser's hidden list. `{ urls }` only asks which of them are already in the inbox.
export async function POST(req: Request) {
  const body: InboxQuery | { urls: string[] } = await req.json();
  const { inbox, status } = await loadInbox();
  if (status.state === "error" || status.state === "unreachable") return Response.json({ error: status.reason }, { status: 502 });
  if ("urls" in body) {
    const wanted = new Set(body.urls);
    return Response.json({ urls: inbox.filter((j) => wanted.has(j.url)).map((j) => j.url) });
  }
  return Response.json(viewInbox(inbox, body, Date.now()));
}
