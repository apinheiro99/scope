import { Card } from "@/components/scope-ui";
import { Badge } from "@/components/ui/badge";
import type { PostingMatch } from "@/lib/posting-source";
import { MatchBadge } from "./match-badge";

const PART_LABEL: Record<keyof PostingMatch["explanation"]["fits"], string> = {
  requirements: "Requirements", role: "Role", seniority: "Seniority", location: "Location",
};

type Requirement = PostingMatch["explanation"]["matched"][number];

function RequirementList({ title, items, tone }: { title: string; items: Requirement[]; tone: "good" | "warn" }) {
  return (
    <div>
      <h3 className="text-xs text-muted">{title} ({items.length})</h3>
      <ul className="mt-1.5 flex flex-wrap gap-1.5">
        {items.map((item) => (
          <li key={item.name}>
            <Badge tone={item.importance === "preferred" ? "muted" : tone} title={item.importance}>{item.name}</Badge>
          </li>
        ))}
        {items.length === 0 && <li className="text-xs text-faint">None</li>}
      </ul>
    </div>
  );
}

/** Why a posting has its percentage: the fit of each part, then what the resume covers and what it does not. */
export function MatchCard({ match }: { match: PostingMatch }) {
  const { fits, matched, missing } = match.explanation;
  return (
    <Card className="mt-6" data-testid="posting-match">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-medium text-foreground">Match with {match.resume}</h2>
        {match.percent === null ? <Badge>Not enough data</Badge> : <MatchBadge percent={match.percent} />}
      </div>
      <dl className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted">
        {(Object.keys(PART_LABEL) as (keyof typeof PART_LABEL)[]).map((part) => (
          <div key={part} className="flex gap-1.5">
            <dt>{PART_LABEL[part]}</dt>
            <dd className="tabular-nums text-foreground">{fits[part] === null ? "not stated" : `${Math.round(fits[part] * 100)}%`}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-4 space-y-3">
        <RequirementList title="Covered by the resume" items={matched} tone="good" />
        <RequirementList title="Missing from the resume" items={missing} tone="warn" />
      </div>
    </Card>
  );
}
