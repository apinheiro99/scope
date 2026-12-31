// src/lib/screen-routes.ts — Story #880 / Task #881: the routes whose operational state is ONE backend screen snapshot.
// Their snapshot provider is the only periodic owner of the page, so the root AutoRefresh must not also re-render them.
export const SNAPSHOT_SCREEN_ROUTES: readonly string[] = ["/today/systems", "/observability/health", "/observability/setup", "/observability", "/pipeline", "/config", "/logs"];

export const ownsSnapshot = (pathname: string | null): boolean => !!pathname && SNAPSHOT_SCREEN_ROUTES.includes(pathname.replace(/\/+$/, "") || "/");
