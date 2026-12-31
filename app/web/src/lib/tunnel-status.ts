/** State of the ChatGPT tunnel, read from tunnel-client's own health server. */
export type TunnelState = "on" | "not-ready" | "off";

export async function readTunnelState(baseUrl: string, get: (url: string, init?: RequestInit) => Promise<Response> = fetch): Promise<TunnelState> {
  try {
    const answer = await get(`${baseUrl}/readyz`, { signal: AbortSignal.timeout(2000), cache: "no-store" });
    return answer.ok ? "on" : "not-ready";
  } catch {
    return "off";
  }
}
