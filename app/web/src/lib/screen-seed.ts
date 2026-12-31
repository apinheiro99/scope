// Server-side seed of a screen snapshot: the page asks the backend for the screen snapshot ONCE and hands it to the provider as
// the first frame, so the first meaningful paint and every later refresh are the same backend generation (Story #880 / #881).
import { apiBase } from "@/lib/inbox-source";
import type { SnapshotEnvelope } from "@/lib/screen-snapshot";

const SEED_TIMEOUT_MS = 45_000;

/** The snapshot envelope, or null when the backend cannot answer (the client provider then loads it itself). */
export async function seedScreenSnapshot<V>(screen: string, params: Record<string, unknown> = {}): Promise<SnapshotEnvelope<V> | null> {
  try {
    const p = Object.keys(params).length ? `?p=${encodeURIComponent(JSON.stringify(params))}` : "";
    const res = await fetch(`${apiBase()}/screens/${screen}${p}`, { cache: "no-store", signal: AbortSignal.timeout(SEED_TIMEOUT_MS) });
    const body: { status?: string; data?: SnapshotEnvelope<V> } = await res.json();
    return res.ok && body.status === "ok" && body.data ? body.data : null;
  } catch {
    return null;
  }
}
