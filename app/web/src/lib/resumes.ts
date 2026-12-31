// Types, browser client of the resumes API, and the shared wording of a match percentage.
import { fetchObservability, OBSERVABILITY_API_URL } from "./observability.ts";

export type ResumeSummary = { id: number; name: string; version: number; active: boolean; archived: boolean; updatedAt: string };
export type Resume = ResumeSummary & { content: string; roles?: string[] };
export type ResumesView = { resumes: ResumeSummary[]; progress: { total: number; done: number } | null };
export type ResumeChange = { name?: string; content?: string; archived?: boolean };

const CHANGE_TIMEOUT_MS = 15_000;

export const fetchResume = (id: number) => fetchObservability<Resume>(`/resumes/${id}`);

/** Throws an Error with the API's reason, so a screen can show it. */
async function send(method: "POST" | "PATCH", path: string, body?: object): Promise<Resume> {
  const res = await fetch(`${OBSERVABILITY_API_URL}${path}`, {
    method,
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(CHANGE_TIMEOUT_MS),
  });
  const answer: { status?: string; reason?: string; data?: Resume } | null = await res.json().catch(() => null);
  if (!res.ok || answer?.status !== "ok" || !answer.data) throw new Error(answer?.reason || `HTTP ${res.status}`);
  return answer.data;
}

export const createResume = (name: string, content: string) => send("POST", "/resumes", { name, content });
export const activateResume = (id: number) => send("POST", `/resumes/${id}/activate`);
export const changeResume = (id: number, change: ResumeChange) => send("PATCH", `/resumes/${id}`, change);

export const activeResume = (view: ResumesView) => view.resumes.find((resume) => resume.active) ?? null;
export const isMatching = ({ progress }: ResumesView) => progress !== null && progress.done < progress.total;

export type MatchTone = "good" | "warn" | "muted";
export function matchTone(percent: number): MatchTone {
  if (percent >= 75) return "good";
  return percent >= 50 ? "warn" : "muted";
}
