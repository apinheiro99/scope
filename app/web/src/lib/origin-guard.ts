// Same-origin / loopback guard, shared by any local-first HTTP surface that
// must not answer an unauthenticated cross-origin or LAN-reachable request.
//
// Originally written for the web dashboard's /api routes (see
// app/web/src/proxy.ts) — extracted here (Taiga SCOPE Story #8 / Task #33)
// so the observability API can reuse the exact same decision logic instead
// of duplicating it.
//
//   F1 — drive-by: any web page the user visits can fetch() a loopback port
//        in the background (classic CSRF/DNS-rebinding-style drive-by).
//   F2 — LAN: if the server is bound to 0.0.0.0, anyone on the same network
//        can hit it directly.
//
// Two independent layers, both must pass:
//
//   Origin layer (F1): trust Sec-Fetch-Site when the browser sends it, fall
//     back to comparing Origin against Host for older/non-browser clients.
//   Host layer (F2): only answer on a loopback Host by default; extra hosts
//     require an explicit opt-in (an allowlist Set built by the caller).

/** Lowercase a Host/authority, drop the port, unwrap a bracketed IPv6 literal. */
export function normalizeHost(hostHeader: string | null | undefined): string {
  if (!hostHeader) return "";
  const host = String(hostHeader).trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end === -1 ? host.slice(1) : host.slice(1, end);
  }
  // A single colon is host:port; two or more is a bare IPv6 literal (no port).
  const colon = host.indexOf(":");
  if (colon === -1 || host.indexOf(":", colon + 1) !== -1) return host;
  return host.slice(0, colon);
}

/** True for localhost, the whole 127.0.0.0/8 range, and the IPv6 loopback. */
export function isLoopbackHost(host: string | null | undefined): boolean {
  const h = normalizeHost(host);
  if (h === "localhost" || h === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** Parse the opt-in env value ("host1, host2:port host3") into a Set of hosts. */
export function parseAllowedHosts(envValue: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!envValue) return out;
  for (const token of String(envValue).split(/[\s,]+/)) {
    const h = normalizeHost(token);
    if (h) out.add(h);
  }
  return out;
}

export type OriginGuardRequest = {
  secFetchSite: string | null | undefined;
  origin: string | null | undefined;
  host: string | null | undefined;
  allowedHosts: Set<string> | null | undefined;
  // Set only by a caller whose listening socket is verified loopback-only
  // (e.g. it never reads a non-loopback bind address at startup). Skips the
  // Host-header allowlist (F2) because the socket bind already proves LAN
  // unreachability — the Host header itself can be unreliable in that case
  // (e.g. a reverse-proxy in front of it may forward the original client
  // Host verbatim instead of rewriting it to the proxied destination). Only
  // the Origin/Sec-Fetch-Site layer (F1, drive-by from a local browser tab)
  // still applies. Never set this for a server that can bind non-loopback.
  trustHostBinding?: boolean;
  // Original browser-facing Host as forwarded by a trusted reverse proxy
  // (X-Forwarded-Host). Used ONLY by the Origin fallback below, and only when
  // trustHostBinding is true: the dashboard's Next rewrite hands the API
  // `Host: 127.0.0.1:4310`, so a same-origin write from a plain-HTTP page
  // (http://devbox:3000, where browsers send no Sec-Fetch-Site) would
  // otherwise never match its own Origin.
  forwardedHost?: string | null;
};

export type OriginGuardDecision = { ok: true } | { ok: false; status: number; reason: string };

function block(reason: string): OriginGuardDecision {
  return { ok: false, status: 403, reason };
}

/** Decide whether a request may proceed. */
export function checkRequest({ secFetchSite, origin, host, allowedHosts, trustHostBinding, forwardedHost }: OriginGuardRequest): OriginGuardDecision {
  // Host layer (F2): must be loopback, or an explicitly opted-in host —
  // skipped when the caller already guarantees a loopback-only bind.
  if (!trustHostBinding) {
    const normalizedHost = normalizeHost(host);
    if (!normalizedHost) return block("missing Host header");
    const hostAllowed = isLoopbackHost(normalizedHost) || (allowedHosts != null && allowedHosts.has(normalizedHost));
    if (!hostAllowed) {
      return block("this host is not allowed; the server answers loopback only unless explicitly opted in");
    }
  }

  // Origin layer (F1), primary: the Fetch Metadata signal, when present.
  //   same-origin — the app's own fetch()          → allow
  //   none         — a direct navigation/bookmark   → allow (not attacker-forgeable)
  //   same-site / cross-site — another origin        → block
  if (secFetchSite) {
    if (secFetchSite === "same-origin" || secFetchSite === "none") return { ok: true };
    return block(`cross-origin request refused (Sec-Fetch-Site: ${secFetchSite})`);
  }

  // Origin layer, fallback: no Fetch Metadata (old browser / non-browser).
  // If an Origin is present it must match Host; absent Origin (curl, server
  // fetch) cannot be a browser CSRF, so allow it.
  if (origin == null) return { ok: true };
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return block("invalid Origin header"); // includes the opaque "null" origin
  }
  // Behind the proxy of a container deployment the socket is not loopback-only, so the
  // forwarded host counts only when it was opted in like any other browser-facing host.
  const forwardedAllowed = forwardedHost != null && allowedHosts != null && allowedHosts.has(normalizeHost(forwardedHost) ?? "");
  const effectiveHost = forwardedHost && (trustHostBinding || forwardedAllowed) ? forwardedHost : host;
  if (originHost !== String(effectiveHost).trim().toLowerCase()) {
    return block("cross-origin request refused (Origin does not match Host)");
  }
  return { ok: true };
}
