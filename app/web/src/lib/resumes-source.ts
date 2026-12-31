// Server-side read of the resumes, for the page that is re-rendered by the root AutoRefresh.
import { apiBase } from "@/lib/inbox-source";
import { activeResume, type Resume, type ResumesView } from "@/lib/resumes";

export type ResumesSource = { view: ResumesView; error: null } | { view: null; error: string };

export async function readResumes(): Promise<ResumesSource> {
  try {
    const res = await fetch(`${apiBase()}/resumes`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    const body: { status?: string; reason?: string; data?: ResumesView } = await res.json();
    if (res.ok && body.status === "ok" && body.data) return { view: body.data, error: null };
    return { view: null, error: body.reason ?? `HTTP ${res.status}` };
  } catch (err) {
    return { view: null, error: err instanceof Error ? err.message : "the SCOPE API did not answer" };
  }
}

/** Job titles of the active resume, the roles Explore searches for; none when it cannot be read. */
export async function readActiveResumeRoles(): Promise<string[]> {
  const { view } = await readResumes();
  const active = view && activeResume(view);
  if (!active) return [];
  try {
    const res = await fetch(`${apiBase()}/resumes/${active.id}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    const body: { data?: Resume } = await res.json();
    return body.data?.roles ?? [];
  } catch {
    return [];
  }
}
