// A posting the selected agent read on a career page (MCP tool scope_add_posting). The facts go through the same
// Posting Enrichment as a scanned job, so identity, duplicates and later retrieval work the same way.
import type { DbDriver } from "../db/driver.ts";
import { ActionError } from "../lib/action-error.ts";
import { rejectPrivateOrInvalid } from "../liveness/browser.mjs";
import { enrichPosting, type PostingEnrichmentResult } from "../posting-enrichment.ts";
import { careerSiteLink, CAREER_SITE_KIND } from "./ask-ai.ts";

export interface AgentPosting {
  company: string;
  title: string;
  location?: string;
  description?: string;
  /** Either the job's address, or the task and link number it was listed under. */
  url?: string;
  task?: string;
  link?: number;
}

export async function addAgentPosting(db: DbDriver, posting: AgentPosting): Promise<PostingEnrichmentResult> {
  const { company, title, location, description } = posting;
  if (!company.trim() || !title.trim()) throw new ActionError(400, "company and title are required");
  const url = posting.url || (posting.task && posting.link ? await careerSiteLink(db, posting.task, posting.link) : "");
  if (!url) throw new ActionError(400, "give url, or task and link");
  const bad = rejectPrivateOrInvalid(url);
  if (bad) throw new ActionError(400, bad.reason);
  return enrichPosting(db, {
    origin: "ats",
    url,
    provider: CAREER_SITE_KIND,
    company: company.trim(),
    title: title.trim(),
    location,
    description,
    extractionMethod: "ai_agent",
    snapshot: { contentType: "application/json", sourceMethod: "ai-agent", payload: JSON.stringify(posting), captureStatus: description ? "success" : "partial" },
  });
}
