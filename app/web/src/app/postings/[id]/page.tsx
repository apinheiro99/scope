import { PageHeader } from "@/components/scope-ui";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ExternalLink, FileText } from "lucide-react";
import { loadPosting, loadPostingMatch } from "@/lib/posting-source";
import { postingRef, providerLabel, seniorityBadge, IDENTITY_CONFLICT_LABEL, postingHref } from "@/lib/inbox-table";
import { Badge } from "@/components/ui/badge";
import { MatchCard } from "@/components/resumes/match-card";
import { CompanyLogo, CompanyTitle } from "@/components/company-logo";
import { ReevaluateButton } from "@/components/onboarding/reevaluate-button";

// Why a description is missing, told apart (Taiga Issue #391): an absent value is never "the source had none" unless that is what happened.
const DESCRIPTION_GAP: Record<string, string> = {
  not_attempted: "Not fetched: the stored link is a tracking link, which SCOPE does not open on its own (the destination may be a different site).",
  blocked: "The posting page refused automated access (login wall, captcha or security challenge), so its description could not be read. SCOPE does not bypass this.",
  failed: "The posting link could not be resolved, so its description could not be read.",
  no_description: "No description is on record for this posting.",
};

export const dynamic = "force-dynamic";

// The internal page of a posting (Taiga Issue #389): where a Pipeline row opens. Leaving SCOPE is the explicit
// "Open the posting" link below. Only values the source provided are shown; a missing value is missing, never filled in.
export default async function PostingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id: raw } = await params;
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id) || id < 1) notFound();
  const [result, match] = await Promise.all([loadPosting(id), loadPostingMatch(id)]);
  if (result.state === "not_found") notFound();
  if (result.state === "unavailable") {
    return (
      <div className="mx-auto max-w-3xl px-6 py-8">
        <Link href="/pipeline" className="inline-flex items-center gap-1.5 text-sm text-muted transition-colors hover:text-brand-text">
          <ArrowLeft className="size-4" /> Pipeline
        </Link>
        <p className="mt-6 text-sm text-muted" data-testid="posting-unavailable">Posting {postingRef(id)} could not be loaded: {result.reason}</p>
      </div>
    );
  }
  const p = result.posting;
  const seniority = seniorityBadge(p.title);
  const facts = [p.location, p.facts.modality, p.facts.employmentType].filter(Boolean);
  return (
    <div className="mx-auto max-w-3xl px-6 py-8" data-testid="posting-detail" data-posting-id={p.id}>
      <Link href="/pipeline" className="inline-flex items-center gap-1.5 text-sm text-muted transition-colors hover:text-brand-text">
        <ArrowLeft className="size-4" /> Pipeline
      </Link>

      <PageHeader
        className="mt-5"
        eyebrow={<span className="select-all font-mono uppercase tracking-[0.18em]" data-testid="posting-ref">{postingRef(p.id)}</span>}
        title={p.company ? <CompanyTitle name={p.company} /> : <span className="text-muted">Company not provided</span>}
        subtitle={p.title}
      >
        <div className="flex flex-wrap items-center gap-2.5">
          {seniority && <Badge>{seniority}</Badge>}
          <Badge>{providerLabel(p.provider)}</Badge>
          <Badge tone={p.state === "expired" ? "warn" : "muted"}>{p.state}</Badge>
          {p.url && (
            <a href={p.url} target="_blank" rel="noopener noreferrer" title={p.enrichment.urlKind === "tracking" ? "Tracking link: where it leads is decided by the sender and can change between opens" : "Open the posting"} data-url-kind={p.enrichment.urlKind} className="inline-flex items-center gap-1 text-sm text-brand-text hover:underline max-sm:min-h-[44px]">
              <ExternalLink className="size-4" /> {p.enrichment.urlKind === "tracking" ? "Open the source link" : "Open the posting"}
            </a>
          )}
          {p.url && p.enrichment.urlKind === "tracking" && (
            <span className="text-xs italic text-faint" data-testid="tracking-link-note">Tracking link: the destination may differ between opens and is not verified as this posting.</span>
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
          {facts.map((f) => <span key={f}>{f}</span>)}
          <span className="tabular-nums text-faint">Posted {p.postedAt}</span>
        </div>
      </PageHeader>

      {p.identityConflicts.length > 0 && (
        <section className="mt-6 text-sm text-muted" data-testid="identity-conflict">
          <p className="text-faint">The provider gave these postings the same job ID. They are different opportunities and both were kept.</p>
          <p className="mt-1">
            {IDENTITY_CONFLICT_LABEL}{" "}
            {p.identityConflicts.map((c, i) => (
              <span key={c.postingId}>
                {i > 0 && ", "}
                <Link href={postingHref(c.postingId)} className="underline decoration-dotted underline-offset-2 hover:text-brand-text">{postingRef(c.postingId)}</Link>
              </span>
            ))}
          </p>
        </section>
      )}

      {p.applications.length > 0 && (
        <section className="mt-6" data-testid="linked-applications">
          <h2 className="text-sm font-medium text-foreground">Application report</h2>
          <ul className="mt-2 space-y-1 text-sm">
            {p.applications.map((a) => (
              <li key={a.n}>
                <Link href={`/pipeline/${a.n}`} className="inline-flex items-center gap-1.5 text-brand-text hover:underline">
                  <FileText className="size-4" /> Application #{a.n} · {a.status}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {match && <MatchCard match={match} />}

      <ReevaluateButton postingId={p.id} />

      <section className="mt-6" data-testid="posting-description">
        <h2 className="text-sm font-medium text-foreground">Description</h2>
        {p.facts.description ? (
          <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-muted">{p.facts.description}</p>
        ) : (
          <p className="mt-2 text-sm italic text-faint" data-testid="description-gap" data-enrichment-state={p.enrichment.state}>{DESCRIPTION_GAP[p.enrichment.state]}</p>
        )}
      </section>
    </div>
  );
}
