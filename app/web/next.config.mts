import type { NextConfig } from "next";

// Screens that moved under another menu entry: the old URL keeps answering (query string passes through).
const MOVED_SCREENS = {
  "/dashboard": "/today/systems",
  "/followups": "/pipeline/followups",
  "/portals": "/explore/portals",
  "/health": "/observability/health",
  "/onboarding": "/observability/setup",
};

const nextConfig: NextConfig = {
  // Two lockfiles exist on purpose (repo root + web/), so Next would infer the
  // repo root as the workspace root. On Windows that misinference can send
  // Turbopack's postcss workers into an unbounded respawn loop that exhausts
  // all RAM (vercel/next.js#92978) — pin the root to this app.
  turbopack: { root: import.meta.dirname },
  // The dashboard is always accessed as http://scope-dev:3000 in this
  // container (never localhost/127.0.0.1) — without this, Next dev's
  // cross-origin guard silently blocks the JS chunks themselves, so the
  // page's client-side code never runs and every panel sits on its static
  // "Loading…" placeholder forever with no fetch ever attempted.
  allowedDevOrigins: ["scope-dev", ...(process.env.SCOPE_DEV_ORIGINS?.split(",") ?? [])], // LAN addresses and test-owned stacks (Task #905)
  // Allow a throwaway build dir (e.g. BUILD_DIST=.next-prod) so a production
  // `next build` can run without clobbering a live `next dev` .next.
  ...(process.env.BUILD_DIST ? { distDir: process.env.BUILD_DIST } : {}),
  // Proxy the Observability API through this server instead of requiring
  // the browser to reach a second port (4310) directly — only this app's
  // own port needs to be exposed/forwarded to the viewer's network.
  async redirects() {
    return Object.entries(MOVED_SCREENS).map(([source, destination]) => ({ source, destination, permanent: false }));
  },
  async rewrites() {
    const target = process.env.OBSERVABILITY_API_INTERNAL_URL || "http://127.0.0.1:4310";
    return [{ source: "/api/observability/:path*", destination: `${target}/:path*` }];
  },
};

export default nextConfig;
