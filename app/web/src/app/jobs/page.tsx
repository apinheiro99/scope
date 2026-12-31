"use client";

import { scorePercent } from "@/lib/format";
import Link from "next/link";
import { Check, AlertTriangle, Clock, Loader2, Trash2, X } from "lucide-react";
import { useJobs, type Job } from "@/components/jobs/job-store";
import { pillTone } from "@/components/jobs/worker-pills";
import { TUNNEL_AGENT } from "@/lib/ai-queue";
import { agentName } from "@/lib/agent-name";
import { Card, PageHeader } from "@/components/scope-ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

function state(job: Job): string {
  if (job.waiting) return "waiting";
  return job.status === "error" ? "failed" : job.status;
}

function StateIcon({ job }: { job: Job }) {
  if (job.waiting) return <Clock className="size-4 shrink-0 text-faint" />;
  if (job.status === "running") return <Loader2 className="size-4 shrink-0 animate-spin text-brand-text" />;
  if (job.status === "error") return <AlertTriangle className="size-4 shrink-0 text-dash-error" />;
  return <Check className="size-4 shrink-0 text-dash-ok" />;
}

export default function QueuePage() {
  const { jobs, agent, removeJob, clearFinished } = useJobs();
  const waiting = jobs.filter((j) => j.waiting).length;
  // The store is newest first; what is still in line is shown in the order it will be taken.
  const inLine = jobs.filter((j) => j.status === "running").reverse();
  const listed = [...inLine, ...jobs.filter((j) => j.status !== "running")];

  return (
    <div className="mx-auto max-w-4xl px-6 py-10">
      <PageHeader
        title="Queue"
        subtitle={<><span className="tabular-nums">{waiting}</span> waiting, oldest first{agent ? `, taken by ${agentName(agent)}` : ""}.</>}
        actions={jobs.some((j) => j.status !== "running") && (
          <Button variant="outline" size="sm" onClick={clearFinished}>
            <Trash2 className="size-3.5" /> Clear finished
          </Button>
        )}
      />

      {agent === TUNNEL_AGENT && waiting > 0 && (
        <Card variant="accent" className="mt-6 px-4 py-3 text-sm">
          SCOPE runs nothing with the tunnel selected. Tell ChatGPT: &ldquo;there is work for you in SCOPE&rdquo;.
        </Card>
      )}

      {jobs.length === 0 ? (
        <Card variant="dashed" className="mt-8 px-6 py-12 text-center text-sm text-muted">
          Nothing queued. AI tasks such as <span className="text-foreground">Evaluate</span> show up here.
        </Card>
      ) : (
        <Card as="ul" className="p-0 mt-6 divide-y divide-border overflow-hidden">
          {listed.map((j) => (
            <li key={j.id} className="flex items-center gap-1 pr-2 transition-colors hover:bg-surface-hover">
              <Link href={`/jobs/${j.id}`} className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3">
                <StateIcon job={j} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{j.title}</div>
                  <div className="truncate text-xs text-muted">
                    {j.status === "error" ? j.steps.at(-1)?.label : j.result?.summary || j.subtitle}
                  </div>
                </div>
                {j.result?.score != null && <Badge tone={pillTone(j)}>{scorePercent(j.result.score)}</Badge>}
                <span className="shrink-0 text-xs capitalize text-faint">{state(j)}</span>
              </Link>
              <Button variant="ghost" size="sm" onClick={() => removeJob(j.id)} aria-label={`Remove ${j.title}`}>
                <X className="size-3.5" />
              </Button>
            </li>
          ))}
        </Card>
      )}
    </div>
  );
}
