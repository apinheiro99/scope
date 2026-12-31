"use client";

import { Button } from "@/components/ui/button";
import { Card, DataTable, type TableColumn } from "@/components/scope-ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bookmark, BookmarkCheck, ExternalLink, Loader2, X } from "lucide-react";
import type { InboxJob } from "@/lib/scope";
import { MatchBadge } from "@/components/resumes/match-badge";
import { CompanyLogo } from "@/components/company-logo";
import { IDENTITY_CONFLICT_LABEL, isRowControl, nextInboxSort, pipelineRowClass, postingHref, postingRef, providerLabel, seniorityBadge, type InboxSort, type InboxSortKey } from "@/lib/inbox-table";
import { cn } from "@/lib/cn";

export type RowScore = { score: number | null; tone: "good" | "warn" | "bad" | "muted"; jobId: string; running: boolean };

export type InboxTableRow = { job: InboxJob; age: number | null; scored?: RowScore };

const COLUMNS: { key: InboxSortKey; label: string }[] = [
  { key: "company", label: "Company" },
  { key: "role", label: "Role" },
  { key: "location", label: "Location" },
  { key: "date", label: "Date" },
  { key: "score", label: "Match" },
  { key: "source", label: "Source" },
];
const TABLE_COLUMNS: TableColumn<InboxSortKey | "select" | "actions">[] = [
  { key: "select", label: "Select", hideLabel: true, className: "w-10" },
  ...COLUMNS.map((c) => ({ ...c, sortable: true })),
  { key: "actions", label: "Actions", align: "right", className: "right-0" },
];
const isSortKey = (key: string): key is InboxSortKey => COLUMNS.some((c) => c.key === key);

const NO_SCORE_TEXT = { no_facts_text: "no posting data yet", not_enough_data: "the posting names too few requirements to compare", not_scored_yet: "waiting for the background matching" } as const;

function agoLabel(age: number | null): string | null {
  if (age == null) return null;
  if (age <= 0) return "today";
  if (age === 1) return "yesterday";
  if (age < 7) return `${age}d ago`;
  if (age < 30) return `${Math.floor(age / 7)}w ago`;
  return `${Math.floor(age / 30)}mo ago`;
}

function ScoreCell({ row }: { row: InboxTableRow }) {
  const { job, scored } = row;
  if (scored?.running) {
    return (
      <Link href={`/jobs/${scored.jobId}`} className="inline-flex items-center gap-1.5 text-xs text-brand-text">
        <Loader2 className="size-3.5 animate-spin" /> Scoring…
      </Link>
    );
  }
  const fit = job.fit;
  if (!fit) return <span className="text-xs italic text-muted" title="Ranking unavailable">—</span>;
  if (fit.matchPercent === null) {
    const reason = fit.noScoreReason ?? "not_scored_yet";
    return <span className="text-xs italic text-muted" title={`No match percentage: ${NO_SCORE_TEXT[reason]}`}>{reason === "not_enough_data" ? "not enough data" : "—"}</span>;
  }
  return (
    <span title={`Matched ${fit.scoredAt ?? ""}${fit.stale ? " — posting data changed since; matched again on the next run" : ""}`}>
      <MatchBadge percent={fit.matchPercent} />{fit.stale && <span className="ml-1 text-[11px] text-faint">stale</span>}
    </span>
  );
}

// One raw posting per row. Only real data: a missing company, location or score is shown
// as missing, never filled in. Save→shortlist / Skip→hidden are free + undoable (parent).
export function InboxTable({
  rows,
  sort,
  onSort,
  selected,
  isShortlisted,
  onToggleSelect,
  onSave,
  onSkip,
}: {
  rows: InboxTableRow[];
  sort: InboxSort;
  onSort: (s: InboxSort) => void;
  selected: Set<string>;
  isShortlisted: (url: string) => boolean;
  onToggleSelect: (url: string) => void;
  onSave: (job: InboxJob) => void;
  onSkip: (job: InboxJob) => void;
}) {
  const router = useRouter();
  // A click anywhere on the row opens the posting inside SCOPE; clicks on real controls keep their own behavior.
  const openDetail = (e: React.MouseEvent, id: number) => {
    if (isRowControl(e.target)) return;
    router.push(postingHref(id));
  };
  return (
    <Card className="mt-3 p-0">
      <DataTable
        columns={TABLE_COLUMNS}
        sort={sort}
        onSort={(key) => { if (isSortKey(key)) onSort(nextInboxSort(sort, key)); }}
        tableClassName="min-w-[56rem]"
        data-testid="inbox-table"
      >
          {rows.map((row) => {
            const { job, age, scored } = row;
            const evaluated = !!scored && (scored.running || scored.score != null);
            const shortlisted = isShortlisted(job.url);
            const isSelected = selected.has(job.url);
            const ago = agoLabel(age);
            const hasConflict = job.identityConflicts.length > 0;
            return (
              <tr key={job.url} id={`posting-${job.id}`} data-testid="inbox-row" data-posting-id={job.id} onClick={(e) => openDetail(e, job.id)} className={pipelineRowClass(isSelected)}>
                <td>
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => onToggleSelect(job.url)}
                    aria-label={`Select ${job.company || "unknown company"} ${job.role}`}
                    className="size-4 accent-brand max-sm:min-h-[44px] max-sm:min-w-[24px]"
                  />
                </td>
                <td className="font-medium text-foreground">
                  {job.company ? (
                    <span className="inline-flex items-center gap-2">
                      <CompanyLogo name={job.company} size={20} />
                      {job.company}
                    </span>
                  ) : (
                    <span className="italic font-normal text-muted" title="The source did not provide a company">Company not provided</span>
                  )}
                  <span data-testid="posting-ref" title="Posting number: select to copy" className="mt-0.5 block select-all text-[11px] font-normal tabular-nums text-faint">{postingRef(job.id)}</span>
                </td>
                <td className="max-w-[26rem]">
                  <span className="line-clamp-2 text-muted">{job.role}</span>
                  {seniorityBadge(job.role) && (
                    <span data-testid="seniority-badge" title="Seniority read from the title" className="mt-0.5 inline-block rounded bg-surface-hover px-1.5 py-0.5 text-[11px] font-medium text-muted">{seniorityBadge(job.role)}</span>
                  )}
                  {hasConflict && (
                    <span data-testid="identity-conflict" className="mt-0.5 block text-[11px] text-faint" title="The provider gave these postings the same job ID. They are different opportunities and both were kept.">
                      {IDENTITY_CONFLICT_LABEL}{" "}
                      {job.identityConflicts.map((c, i) => (
                        <span key={c.postingId}>
                          {i > 0 && ", "}
                          <Link href={postingHref(c.postingId)} className="underline decoration-dotted underline-offset-2 hover:text-brand-text">{postingRef(c.postingId)}</Link>
                        </span>
                      ))}
                    </span>
                  )}
                </td>
                <td className="text-muted">
                  {job.location ? <span className="line-clamp-2">{job.location}</span> : <span className="text-faint" title="The source did not provide a location">—</span>}
                </td>
                <td className="whitespace-nowrap text-muted tabular-nums">
                  {job.postedAt ?? <span className="text-faint">—</span>}
                  {ago && <span className="ml-1.5 text-[11px] text-faint">{ago}</span>}
                </td>
                <td className="whitespace-nowrap">
                  <ScoreCell row={row} />
                </td>
                <td className="whitespace-nowrap">
                  <span className="rounded bg-surface-hover px-1.5 py-0.5 text-[11px] font-medium text-muted">{providerLabel(job.provider)}</span>
                </td>
                <td className="sticky right-0 bg-[var(--control-popup-bg)]">
                  <div className="flex items-center justify-end gap-1">
                    <a
                      href={job.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="Open the posting"
                      aria-label={`Open ${job.role}`}
                      className="inline-flex items-center justify-center rounded-md p-1 text-faint transition-colors hover:bg-surface-hover hover:text-foreground max-sm:min-h-[44px] max-sm:min-w-[44px]"
                    >
                      <ExternalLink className="size-4" />
                    </a>
                    {!evaluated && (
                      <button
                        type="button"
                        onClick={() => onSave(job)}
                        title={shortlisted ? "In your shortlist" : "Save to shortlist"}
                        aria-pressed={shortlisted}
                        className={cn(
                          "inline-flex items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors max-sm:min-h-[44px] max-sm:min-w-[44px]",
                          shortlisted ? "text-brand-text" : "text-muted hover:bg-surface-hover hover:text-brand-text",
                        )}
                      >
                        {shortlisted ? <BookmarkCheck className="size-4" /> : <Bookmark className="size-4" />}
                        <span className="max-sm:hidden">{shortlisted ? "Saved" : "Save"}</span>
                      </button>
                    )}
                    <Button
                      onClick={() => onSkip(job)}
                      title="Skip — hide from the inbox"
                      aria-label={`Skip ${job.company || job.role}`}
                      variant="ghost" size="icon"
                    >
                      <X className="size-4" />
                    </Button>
                  </div>
                </td>
              </tr>
            );
          })}
      </DataTable>
    </Card>
  );
}
