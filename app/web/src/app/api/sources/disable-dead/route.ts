import { forwardToApi } from "@/lib/api-forward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  return forwardToApi("POST", "/sources/disable-dead");
}
