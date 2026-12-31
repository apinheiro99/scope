import { forwardToBrowser } from "@/lib/browser/service";

export const dynamic = "force-dynamic";

export function GET(req: Request): Promise<Response> {
  return forwardToBrowser("/events", { signal: req.signal });
}
