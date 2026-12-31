// Board-level liveness: a posting absent from its ATS board's successful, non-empty public list is closed.
// Anything else (unknown host, failed or empty board) proves nothing.

export interface BoardRef { ats: "greenhouse" | "ashby" | "lever"; board: string; jobId: string }

const PATTERNS: { ats: BoardRef["ats"]; re: RegExp }[] = [
  { ats: "greenhouse", re: /^https:\/\/(?:job-boards|boards)(?:\.eu)?\.greenhouse\.io\/([\w.-]+)\/jobs\/(\d+)(?:[/?#]|$)/ },
  { ats: "ashby", re: /^https:\/\/jobs\.ashbyhq\.com\/([\w.%-]+)\/([0-9a-f-]{36})(?:[/?#]|$)/ },
  { ats: "lever", re: /^https:\/\/jobs\.lever\.co\/([\w.-]+)\/([0-9a-f-]{36})(?:[/?#]|$)/ },
];

export function boardRefOf(url: string): BoardRef | null {
  for (const { ats, re } of PATTERNS) {
    const m = url.match(re);
    if (m) return { ats, board: m[1], jobId: m[2] };
  }
  return null;
}

export function boardApiUrl({ ats, board }: BoardRef): string {
  if (ats === "greenhouse") return `https://boards-api.greenhouse.io/v1/boards/${board}/jobs`;
  if (ats === "ashby") return `https://api.ashbyhq.com/posting-api/job-board/${board}`;
  return `https://api.lever.co/v0/postings/${board}?mode=json`;
}

/** Job ids listed by a board response; null when the body is not the expected shape or lists nothing. */
export function listedIds(ats: BoardRef["ats"], body: unknown): Set<string> | null {
  const jobs = ats === "lever" ? body : (body as { jobs?: unknown } | null)?.jobs;
  if (!Array.isArray(jobs) || jobs.length === 0) return null;
  return new Set(jobs.map((j) => String((j as { id?: unknown }).id)));
}
