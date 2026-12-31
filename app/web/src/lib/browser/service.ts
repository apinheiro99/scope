// How the web server reaches the browser process. The port's owner is src/browser/settings.ts (a test keeps the two equal).
export function browserServiceUrl(env: Record<string, string | undefined> = process.env): string {
  return `http://127.0.0.1:${env.SCOPE_BROWSER_PORT || 4312}`;
}

/** Relays a Browser screen request to the browser process. `no-transform` keeps Next from buffering the stream. */
export async function forwardToBrowser(path: string, init?: RequestInit): Promise<Response> {
  try {
    const res = await fetch(`${browserServiceUrl()}${path}`, { ...init, cache: "no-store" });
    return new Response(res.body, {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/json", "cache-control": "no-store, no-transform" },
    });
  } catch {
    return Response.json({ status: "error", reason: "the browser is not running" }, { status: 503 });
  }
}
