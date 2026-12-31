"use client";

// Observability answers one question first: "are jobs coming in, and if not, what do I do?". The backend composes the verdict
// (src/lib/operational/operations-overview.ts); this view only renders it. It is also the one place
// where workers are switched on and off and scheduled. Component detail and logs stay in Health and onboarding capacity in its own page.
import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { ScheduleSettings } from "./schedule-settings";
import { ScopeControl } from "./scope-control";
import Link from "next/link";
import { ArrowRight, RefreshCw } from "lucide-react";
import { humanizeTimestamp, rawTimestamp } from "@/lib/format-time";
import { Card, EmptyState, PageHeader, SectionHeader, StatusPill, UnreachableState, type Status, DataTable, type TableColumn } from "@/components/scope-ui";
import { RenewAccessButton } from "@/components/health/renew-access-button";
import { ScreenFreshness, ScreenSnapshotProvider, useScreenSnapshot } from "@/components/screen/screen-snapshot";
import type { ActionItem, FailureGroup, FlowStage, WorkerFreshness } from "@/lib/operations-overview";
import type { ObservabilityScreenView } from "@/lib/screen-views";
import type { SchedulerEntry } from "@/lib/dashboard-status";
import type { SchedulerName } from "@/lib/monitored-systems";
import { patchScheduler } from "@/lib/observability";
import { humanIntent } from "@/lib/schedule-model";
import { saveWithToast } from "@/lib/toast";

const LINK = "text-xs font-medium text-landing underline underline-offset-4 hover:opacity-80";

function When({ at, none }: { at: string | null; none: string }) {
  return at ? <span title={rawTimestamp(at)}>{humanizeTimestamp(at)}</span> : <span>{none}</span>;
}

function ActionRow({ item, onRenewed }: { item: ActionItem; onRenewed: () => void }) {
  const { action } = item;
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0" data-action={item.id}>
      <div className="min-w-0 flex-1 basis-72">
        <p className={`text-sm font-semibold ${item.tone === "error" ? "text-dash-error" : "text-dash-warn"}`}>{item.title}</p>
        <p className="mt-0.5 text-xs text-muted">{item.why}</p>
      </div>
      {action.intent === "renew-email-access"
        ? <RenewAccessButton label={action.label} onFinished={onRenewed} />
        : <Link href={action.href ?? "/observability/health"} className={buttonVariants({ variant: "primary", size: "sm" })}>{action.label}</Link>}
    </li>
  );
}

const STAGE: Record<FlowStage["id"], { label: string; unit: string }> = {
  collected: { label: "Collected", unit: "e-mails and scan results" },
  extracted: { label: "Extracted", unit: "items read" },
  postings: { label: "Postings", unit: "new jobs" },
  ranked: { label: "Ranked", unit: "jobs scored" },
};
const FLOW_STATUS: Record<FlowStage["state"], Status> = { moving: "ok", stuck: "attention", quiet: "no_data" };

function Stage({ stage, last }: { stage: FlowStage; last: boolean }) {
  return (
    <Card as="li" className="relative p-3" data-stage={stage.id} data-state={stage.state}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-landing">{STAGE[stage.id].label}</h3>
        <StatusPill status={FLOW_STATUS[stage.state]} label={stage.state} />
      </div>
      <p className="mt-2 text-2xl font-semibold tabular-nums text-landing">{stage.done.toLocaleString("en-US")}</p>
      <p className="text-xs text-muted">{STAGE[stage.id].unit}</p>
      <p className="mt-2 text-xs text-muted">Last: <When at={stage.lastAt} none="never" /></p>
      {stage.waiting !== null && <p className="text-xs text-muted">{stage.waiting.toLocaleString("en-US")} waiting or in progress</p>}
      {stage.failed > 0 && <p className="text-xs text-dash-error">{stage.failed.toLocaleString("en-US")} failed</p>}
      {!last && <ArrowRight aria-hidden className="absolute -right-3.5 top-1/2 hidden size-4 -translate-y-1/2 text-faint lg:block" />}
    </Card>
  );
}

const UP_LABEL: Record<WorkerFreshness["tone"], string> = { ok: "running", attention: "needs attention", error: "last run failed", unknown: "not confirmed" };
const workerLabel = (w: WorkerFreshness): string => (w.process === "up" ? UP_LABEL[w.tone] : w.process === "down" ? "not running" : "turned off");

const WORKER_COLUMNS: TableColumn[] = [
  { key: "on", label: "On" },
  { key: "worker", label: "Worker" },
  { key: "status", label: "Status" },
  { key: "last-success", label: "Last success" },
  { key: "last-run", label: "Last run" },
  { key: "next-run", label: "Next run" },
  { key: "schedule", label: "Schedule" },
];

/** Only a scheduled worker has a switch and a schedule; the onboarding pool is sized on its own screen. */
function WorkerRow({ worker, retentionDays, schedule, onChanged, onEdit }: { worker: WorkerFreshness; retentionDays: number; schedule: SchedulerEntry | undefined; onChanged: () => Promise<void>; onEdit: (name: SchedulerName) => void }) {
  const [saving, setSaving] = useState(false);
  async function setEnabled(entry: SchedulerEntry, enabled: boolean) {
    setSaving(true);
    await saveWithToast(worker.label, async () => {
      const result = await patchScheduler(entry.name, { enabled });
      return result.state === "ok" ? { ok: true, value: enabled } : { ok: false, reason: result.reason };
    });
    await onChanged(); // The switch shows what the backend reports, not what was asked.
    setSaving(false);
  }
  const status: Status = worker.process === "off" ? "no_data" : worker.tone;
  const scheduled = worker.healthHref !== null;
  return (
    <tr data-worker={worker.key}>
      <td>{schedule ? <Switch label={`${worker.label} on`} checked={schedule.configured.enabled} disabled={saving} onChange={(on) => void setEnabled(schedule, on)} /> : "—"}</td>
      <th scope="row" className="text-left text-sm font-medium text-landing">
        {worker.healthHref ? <Link href={worker.healthHref} className="hover:underline">{worker.label}</Link> : <Link href="/observability/onboarding" className="hover:underline">{worker.label}</Link>}
      </th>
      <td><StatusPill status={status} label={workerLabel(worker)} /></td>
      <td className="text-xs text-landing">{scheduled ? <When at={worker.lastSuccessAt} none={`none in ${retentionDays} days`} /> : "no scheduled runs"}</td>
      <td className="text-xs text-muted">{scheduled ? <When at={worker.lastRunAt} none="not recorded" /> : "—"}</td>
      <td className="text-xs text-muted">{worker.nextRun ?? "—"}</td>
      <td className="text-xs">
        {schedule
          ? <button type="button" className={`${LINK} cursor-pointer text-left`} onClick={() => onEdit(schedule.name)}>{humanIntent(schedule.configured).headline}</button>
          : <Link href="/observability/setup#onboarding_worker_limits" className={LINK}>Worker limits</Link>}
      </td>
    </tr>
  );
}

function Failure({ group }: { group: FailureGroup }) {
  return (
    <li className="border-t border-border py-3 first:border-t-0 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-landing"><span className="font-semibold">{group.jobLabel}</span> · {group.cause}</p>
        <StatusPill status={group.recovered ? "ok" : "attention"} label={group.recovered ? "recovered" : "no success since"} />
      </div>
      {group.example && <p className="mt-0.5 truncate text-xs text-landing">{group.example}</p>}
      <p className="mt-0.5 text-xs text-muted">{group.count} failed {group.count === 1 ? "run" : "runs"}, last <When at={group.lastAt} none="unknown" /></p>
      {(group.example || group.healthHref) && (
        <details className="mt-1 text-xs text-muted">
          <summary className="cursor-pointer">Full error and log</summary>
          {group.example && <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px]">{group.example}</pre>}
          {group.healthHref && <Link href={group.healthHref} className={LINK}>Open the log in Health</Link>}
        </details>
      )}
    </li>
  );
}

export function ObservabilityView() {
  return (
    <ScreenSnapshotProvider screen="observability">
      <ObservabilityBody />
    </ScreenSnapshotProvider>
  );
}

function ObservabilityBody() {
  const { view, error, reload, loading } = useScreenSnapshot<ObservabilityScreenView>();
  const overview = view?.overview;
  const [editing, setEditing] = useState<SchedulerName | null>(null);
  const schedules = view?.schedulers.status === "ok" ? view.schedulers.data.schedulers ?? [] : [];
  const editedSchedule = schedules.find((s) => s.name === editing);
  // A failed read must not leave the last good verdict on screen as if it were current.
  const title = error ? "The state of SCOPE cannot be read right now." : overview?.sentence ?? "Checking SCOPE…";
  return (
    <div className="space-y-6">
      <PageHeader
        tone={error ? "error" : overview?.tone ?? "unknown"}
        title={title}
        actions={
          <>
            <ScreenFreshness />
            <Button onClick={() => void reload()} disabled={loading} variant="outline" size="sm">
              <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
            </Button>
          </>
        }
      >
        <nav aria-label="Related screens" className="flex flex-wrap gap-4">
          <Link href="/observability/health" className={LINK}>Health and logs</Link>
          <Link href="/observability/onboarding" className={LINK} data-testid="obs-link-onboarding">Onboarding capacity</Link>
        </nav>
      </PageHeader>

      {error && <Card><UnreachableState reason={`${error}. ${view ? "What follows is the last successful reading." : "Check that the SCOPE API service is running."}`} /></Card>}

      {view && overview && (
        <>
          {overview.actions.length > 0 && (
            <Card data-testid="obs-actions">
              <SectionHeader title="Needs action now" />
              <ul className="mt-3 divide-y divide-border">{overview.actions.map((a) => <ActionRow key={a.id} item={a} onRenewed={() => void reload()} />)}</ul>
            </Card>
          )}

          <Card data-testid="obs-flow">
            <SectionHeader title="Job flow, last 24 hours" />
            <ol className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4 lg:gap-6">{overview.flow.map((s, i) => <Stage key={s.id} stage={s} last={i === overview.flow.length - 1} />)}</ol>
          </Card>

          <Card id="workers" className="scroll-mt-24" data-testid="obs-workers">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <SectionHeader title="Workers" description="Last success is when the work was last really done; a run can start and still fail." />
              <ScopeControl model={view.runtime} onChanged={reload} />
            </div>
            <DataTable columns={WORKER_COLUMNS} className="mt-3" tableClassName="min-w-[52rem]">{overview.workers.map((w) => <WorkerRow key={w.key} worker={w} retentionDays={view.retentionDays} schedule={schedules.find((s) => s.name === w.key)} onChanged={reload} onEdit={setEditing} />)}</DataTable>
          </Card>

          <Card data-testid="obs-failures">
            <SectionHeader title="Failed runs by cause, last 7 days" />
            <div className="mt-3">{overview.failures.length === 0 ? <EmptyState message="No failed run was recorded." /> : <ul>{overview.failures.map((g) => <Failure key={g.id} group={g} />)}</ul>}</div>
          </Card>
        </>
      )}
      {editedSchedule && <ScheduleSettings entry={editedSchedule} onClose={() => setEditing(null)} onSaved={() => void reload()} />}
    </div>
  );
}
