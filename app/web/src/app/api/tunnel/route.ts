import { NextResponse } from "next/server";
import { readTunnelState } from "@/lib/tunnel-status";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ state: await readTunnelState(process.env.SCOPE_TUNNEL_HEALTH_URL || "http://127.0.0.1:8081") });
}
