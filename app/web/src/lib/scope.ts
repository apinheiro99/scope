import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "@/lib/core/safe-write";
// One definition of the `{n}-RESERVED.md` convention, shared with
// run-cli-support.mjs — see report-files.mjs for why it lives there.
import { isReservedReportFile } from "@/lib/report-files.mjs";
import { loadInbox, type InboxState } from "@/lib/inbox-source";
import { loadApplications } from "@/lib/application-source";

/**
 * Resolve the SCOPE "home" — the directory holding the user's sibling
 * files (cv.md, data/, reports/). In production the web/ app lives inside the
 * SCOPE checkout, so the home is its parent (..). Dev overrides via
 * SCOPE_APP_ROOT to read the user's real (gitignored) data from a separate
 * checkout — see web/.env.local.
 */
export function scopeRoot(): string {
  const env = process.env.SCOPE_APP_ROOT?.trim();
  if (env) return env;
  return path.resolve(process.cwd(), "..");
}

/**
 * Absolute path to a core root script (e.g. doctor, verify-portals). The `.mjs`
 * is assembled here from the bare name so the literal never appears as a direct
 * `execFile`/`spawn` argument — Next's bundler statically traces such literals
 * as module imports and fails the production build otherwise.
 */
export function rootScript(name: keyof typeof ROOT_SCRIPTS): string {
  return path.join(scopeRoot(), ROOT_SCRIPTS[name]);
}

/** Where each core script the web runs lives, relative to the checkout. */
export const ROOT_SCRIPTS = {
  doctor: "src/cli/doctor.ts",
  "followup-cadence": "src/followup/cadence.ts",
  "set-status": "src/cli/tracker/set-status.ts",
  tracker: "src/tracker/service.ts",
  "scan-ats-full": "src/cli/scan/full.ts",
  "verify-portals": "scripts/validation/verify-portals.mjs",
  scan: "src/scan/legacy-scan.ts",
} as const;

// Feature-detect the core's `tracker.ts delete --num` row-delete (#1200) by probing
// the local script source — older checkouts lack it, so the delete UI hides itself.
export function trackerCanDelete(): boolean {
  try {
    const src = fs.readFileSync(rootScript("tracker"), "utf8");
    return src.includes("delete") && src.includes("--num");
  } catch {
    return false;
  }
}

/** Current ranking of a posting, from GET /ranking (Story #195). `noScoreReason` is set exactly when the posting has no score. */
export type InboxFit = {
  /** 0-100: how much of what the posting asks for the active resume covers. */
  matchPercent: number | null;
  rankScore: number | null;
  noScoreReason: "no_facts_text" | "not_enough_data" | "not_scored_yet" | null;
  scoredAt: string | null;
  stale: boolean;
};

export type InboxJob = { /** The posting's persistent id (`postings.id`); shown as `#<id>`. */ id: number; /** Other postings sharing this one's provider identity but kept apart on purpose (Story #382). */ identityConflicts: { postingId: number; provider: string }[]; url: string; company: string; role: string; location?: string; compensation?: string; done: boolean; postedAt?: string; /** Provider that supplied the posting, as the postings API reports it (e.g. "workday-full", "gmail:LinkedIn Job Alerts"). */ provider?: string; fit?: InboxFit };

export type Application = {
  n: string;
  date: string;
  company: string;
  /** Intermediary channel (#1596): agency/recruiter firm, "—" for direct, "" when the tracker has no Via column. */
  via: string;
  role: string;
  score: string;
  status: string;
  pdf: string;
  report: string;
  notes: string;
};

/**
 * Server-side lifecycle of the user's setup — mirrors the prerequisite list that
 * doctor.ts uses (cv.md, config/profile.yml, modes/_profile.md, portals.yml), by
 * plain file-stat (no subprocess). Drives the home branch: first-run (no CV) →
 * the CV takeover; in-between (CV but no profile) → gentle nudges; established.
 */
export type LifecyclePhase = "first-run" | "in-between" | "established";
/**
 * Server-side lifecycle, mirroring the core doctor.ts prerequisite list with the
 * SAME existsSync semantics (the SSOT the OnboardingBanner already reads via
 * /api/doctor). The 4 user-layer prereqs: cv.md, config/profile.yml,
 * modes/_profile.md, portals.yml.
 *   - first-run  → a TRULY empty install (no cv AND no data): the CV takeover.
 *     CRITICAL back-compat (maintainer): NEVER force onboarding on a user who
 *     already has data (a full pipeline/tracker with no cv.md is valid).
 *   - in-between → has cv/data but setup incomplete: dashboard + the nudge banner.
 *   - established → all 4 prereqs present.
 * onboardingNeeded mirrors doctor.ts: true if ANY prereq is missing → show banner.
 */
export async function doctorState(hasPendingInbox = false): Promise<{
  phase: LifecyclePhase;
  onboardingNeeded: boolean;
  missing: string[];
  hasCv: boolean;
  hasData: boolean;
}> {
  const has = (rel: string) => {
    try {
      return fs.existsSync(path.join(process.env.SCOPE_PRIVATE_DIR || scopeRoot(), rel));
    } catch {
      return false;
    }
  };
  const prereqs: [string, string][] = [
    ["cv.md", "cv.md"],
    ["config/profile.yml", "config/profile.yml"],
    ["modes/_profile.md", "modes/_profile.md"],
    ["portals.yml", "portals.yml"],
  ];
  const missing = prereqs.filter(([rel]) => !has(rel)).map(([, label]) => label);
  const hasCv = has("cv.md");
  const hasData = (await loadApplications()).length > 0 || hasPendingInbox;
  const onboardingNeeded = missing.length > 0;
  const phase: LifecyclePhase = !hasCv && !hasData ? "first-run" : onboardingNeeded ? "in-between" : "established";
  return { phase, onboardingNeeded, missing, hasCv, hasData };
}

export type PipelineSummary = {
  root: string;
  rootExists: boolean;
  inbox: InboxJob[];
  /** Why the inbox is what it is: ok, no_data (store empty), error, or unreachable (API down). */
  inboxStatus: InboxState;
  applications: Application[];
};

/** The inbox comes from the canonical postings API (Story #188); applications from the canonical applications API (Task #839). */
export async function pipelineSummary(): Promise<PipelineSummary> {
  const root = scopeRoot();
  const { inbox, status } = await loadInbox();
  return { root, rootExists: fs.existsSync(root), inbox, inboxStatus: status, applications: await loadApplications() };
}

export type ReportData = { content: string; file: string };

/** Locate the evaluation report for an application number.
 *  The tracker row's own report link is authoritative: report FILE numbers can
 *  differ from application numbers (e.g. app #309 → reports/308-…), so
 *  resolving only by leading filename number misses those. Links are
 *  normalized relative to the tracker file's directory (see #760). Falls back
 *  to the filename scan (reports/{n}-{slug}-{date}.md, possibly zero-padded)
 *  for rows without a parseable link.
 *
 *  Both the linked lookup and the fallback scan skip `{n}-RESERVED.md`
 *  placeholder files.
 *  `reserve-report-num.mjs` writes an empty `NNN-RESERVED.md` sentinel to
 *  claim a report number before a worker has actually written the report;
 *  it's normally deleted once the real report lands (or GC'd after 4h if
 *  abandoned). But "RESERVED" sorts alphabetically before nearly every real
 *  slug (company names start with lowercase/uppercase letters after the
 *  number-dash, "R" often lands mid-alphabet or earlier), so if a sentinel
 *  outlives its report — e.g. a worker was driven directly instead of
 *  through the orchestrator that owns cleanup — `.find()` could return the
 *  empty sentinel instead of the real report, making the report body and the
 *  Apply/PDF-ready checks disappear. */
export function findReportFile(n: string, applications: Application[] = []): string | null {
  const target = parseInt(n, 10);
  if (Number.isNaN(target)) return null;
  // Reports and tracker data live in the private folder when one is configured.
  const home = process.env.SCOPE_PRIVATE_DIR || scopeRoot();
  const app = applications.find((a) => parseInt(a.n, 10) === target);
  const linked = app?.report.match(/\]\(([^)]+)\)/)?.[1];
  if (linked) {
    const p = path.resolve(home, "data", linked);
    // Containment: a hand-edited link must not resolve outside that folder.
    if (p.endsWith(".md") && !isReservedReportFile(p) && containedRealpath(p, home)) return p;
  }
  let files: string[];
  try {
    files = fs.readdirSync(path.join(home, "reports"));
  } catch {
    return null;
  }
  const match = files.find(
    (f) => f.endsWith(".md") && !isReservedReportFile(f) && parseInt(f, 10) === target,
  );
  if (!match) return null;
  const p = path.join(home, "reports", match);
  return containedRealpath(p, home) ? p : null;
}

/** True containment check: resolves symlinks before comparing, so a link
 *  planted under data/ or reports/ can't leak files outside that folder. */
function containedRealpath(p: string, root: string): boolean {
  try {
    return fs.realpathSync(p).startsWith(fs.realpathSync(root) + path.sep);
  } catch {
    return false; // missing file or unresolvable link — treat as not found
  }
}

export function readReport(n: string, applications: Application[] = []): ReportData | null {
  const file = findReportFile(n, applications);
  if (!file) return null;
  try {
    return { content: fs.readFileSync(file, "utf8"), file: path.basename(file) };
  } catch {
    return null;
  }
}

export async function findApplication(n: string): Promise<Application | null> {
  return (await loadApplications()).find((a) => a.n === n) ?? null;
}

/** The CANONICAL user-customization file the CLI/TUI reads. Durable facts the
 *  web assistant learns go HERE (single source of truth) inside a managed marker
 *  block — so the CLI sees them too. No web-only memory store (that would drift). */
export function profilePath(): string {
  return path.join(process.env.SCOPE_PRIVATE_DIR || scopeRoot(), "modes", "_profile.md");
}

const NOTES_START = "<!-- co-web-notes:start -->";
const NOTES_END = "<!-- co-web-notes:end -->";

/** Read back ONLY the web-assistant managed notes from modes/_profile.md (small,
 *  focused — the agent reads the rest of the canonical files itself). Falls back
 *  to the legacy web-only memory file for back-compat. */
export function readMemory(): string {
  try {
    const md = fs.readFileSync(profilePath(), "utf8");
    const i = md.indexOf(NOTES_START);
    const j = md.indexOf(NOTES_END);
    if (i !== -1 && j !== -1 && j > i) return md.slice(i + NOTES_START.length, j).trim();
  } catch {
    /* no _profile.md yet */
  }
  try {
    return fs.readFileSync(path.join(process.env.SCOPE_PRIVATE_DIR || scopeRoot(), "data", "web", "memory.md"), "utf8").trim();
  } catch {
    return "";
  }
}

/** Append a durable fact to the canonical modes/_profile.md (creating the file +
 *  managed block if needed), PRESERVING existing user content. */
export function rememberFact(fact: string): "ok" | "deduped" | "error" {
  const f = fact.trim().replace(/\s+/g, " ").slice(0, 300);
  if (!f) return "deduped";
  const p = profilePath();
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    let md = "";
    try {
      md = fs.readFileSync(p, "utf8");
    } catch {
      md = "";
    }
    const i = md.indexOf(NOTES_START);
    const j = md.indexOf(NOTES_END);
    if (i !== -1 && j !== -1 && j > i) {
      if (md.slice(i, j).includes(f)) return "deduped";
      atomicWrite(p, md.slice(0, j) + `- ${f}\n` + md.slice(j));
      return "ok";
    }
    if (md.includes(f)) return "deduped";
    const section = `\n\n## Notes from the web assistant\n${NOTES_START}\n- ${f}\n${NOTES_END}\n`;
    const base = md.trim() ? md.replace(/\n*$/, "\n") : "# Profile customization\n";
    atomicWrite(p, base + section);
    return "ok";
  } catch {
    return "error";
  }
}
