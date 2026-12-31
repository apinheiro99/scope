// resumes-view.ts — what a screen shows about the resumes: their list (never the text) and how far the active one is matched.
import type { DbDriver } from "../db/driver.ts";
import { matchProgress, type MatchProgress } from "./match-store.ts";
import { ResumeStore, type ResumeSummary } from "./resume-store.ts";

export interface ResumesView { resumes: ResumeSummary[]; progress: MatchProgress | null }

export async function readResumesView(db: DbDriver): Promise<ResumesView> {
  const store = new ResumeStore(db);
  const active = await store.active();
  return { resumes: await store.list(), progress: active && await matchProgress(db, active.versionId) };
}
