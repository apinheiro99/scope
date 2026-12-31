import { forwardToBrowser } from "@/lib/browser/service";

export async function POST(req: Request): Promise<Response> {
  return forwardToBrowser("/input", { method: "POST", headers: { "content-type": "application/json" }, body: await req.text() });
}
