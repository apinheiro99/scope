"use client";

// Logs: every component's structured events in one live feed, filtered by the backend, plus the raw files.
import { useState } from "react";
import { Card, DataTable, EmptyState, ErrorState, MetricCard, PageHeader, Scope } from "@/components/scope-ui";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/control";
import { ScreenFreshness, ScreenSnapshotProvider, useScreenSnapshot } from "@/components/screen/screen-snapshot";
import { RawLogs } from "@/components/logs/raw-logs";
import { humanizeTimestamp } from "@/lib/format-time";
import type { SnapshotEnvelope } from "@/lib/screen-snapshot";
import type { LogEntry, LogsScreenView } from "@/lib/screen-views";

const LEVELS = ["DEBUG", "INFO", "WARN", "ERROR", "CRITICAL"];
const PERIODS = [1, 3, 7];
const DEFAULT_PERIOD = 3;
const TONE: Record<string, BadgeTone> = { INFO: "info", WARN: "warn", ERROR: "bad", CRITICAL: "bad" };
const COLUMNS = [
  { key: "time", label: "Time" },
  { key: "component", label: "Component" },
  { key: "level", label: "Level" },
  { key: "event", label: "Event" },
  { key: "message", label: "Message" },
] as const;

type Filters = { search: string; component: string; level: string; days: number };

/** Only what differs from the default is sent, so the first frame and the server seed are the same request. */
const paramsOf = (f: Filters) => Object.fromEntries(Object.entries(f).filter(([key, value]) => value !== "" && !(key === "days" && value === DEFAULT_PERIOD)));

export function LogsView({ initial }: { initial: SnapshotEnvelope<LogsScreenView> | null }) {
  const [filters, setFilters] = useState<Filters>({ search: "", component: "", level: "", days: DEFAULT_PERIOD });
  return (
    <ScreenSnapshotProvider screen="logs" params={paramsOf(filters)} initial={initial}>
      <Feed filters={filters} change={(next) => setFilters((f) => ({ ...f, ...next }))} />
    </ScreenSnapshotProvider>
  );
}

function Feed({ filters, change }: { filters: Filters; change: (next: Partial<Filters>) => void }) {
  const { view, error, reload } = useScreenSnapshot<LogsScreenView>();
  const [raw, setRaw] = useState(false);
  return (
    <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <PageHeader
        title="Logs"
        subtitle="What every SCOPE component wrote, newest first."
        actions={
          <div className="flex items-center gap-3">
            <ScreenFreshness />
            <Button size="sm" variant="ghost" onClick={() => void reload()}>Refresh</Button>
            <Button size="sm" variant="soft" onClick={() => setRaw(true)} disabled={!view}>Raw logs</Button>
          </div>
        }
      />
      {!view ? (
        <div className="mt-6">{error ? <ErrorState reason={error} /> : <p className="text-sm text-muted">Loading…</p>}</div>
      ) : (
        <>
          <div className="mt-6 grid gap-4 sm:grid-cols-3">
            <MetricCard title="Events" value={view.counters.total.toLocaleString("en-US")} />
            <MetricCard title="Warnings" value={view.counters.warnings.toLocaleString("en-US")} tone={view.counters.warnings ? "attention" : "neutral"} />
            <MetricCard title="Errors" value={view.counters.errors.toLocaleString("en-US")} tone={view.counters.errors ? "crimson" : "neutral"} />
          </div>
          <Card className="mt-4 min-w-0">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <Input aria-label="Search the logs" type="search" placeholder="Search event, message, details" className="min-w-52 flex-1" value={filters.search} onChange={(e) => change({ search: e.target.value })} />
              <Select aria-label="Component" value={filters.component} onChange={(e) => change({ component: e.target.value })}>
                <option value="">All components</option>
                {view.components.map((c) => <option key={c}>{c}</option>)}
              </Select>
              <Select aria-label="Level" value={filters.level} onChange={(e) => change({ level: e.target.value })}>
                <option value="">All levels</option>
                {LEVELS.map((l) => <option key={l}>{l}</option>)}
              </Select>
              <Select aria-label="Period" value={filters.days} onChange={(e) => change({ days: Number(e.target.value) })}>
                {PERIODS.map((d) => <option key={d} value={d}>{d === 1 ? "Today" : `Last ${d} days`}</option>)}
              </Select>
            </div>
            <p className="mb-2 text-xs text-muted" data-testid="logs-window">{windowNote(view)}</p>
            {view.entries.length ? (
              <DataTable columns={COLUMNS} density="compact" className="max-h-[60vh]" tableClassName="min-w-[44rem]">
                {view.entries.map((entry, i) => <Row key={`${entry.ts}-${entry.component}-${i}`} entry={entry} asOf={view.to} />)}
              </DataTable>
            ) : (
              <EmptyState message={view.counters.total ? "No event matches these filters." : "No event has been logged in this period."} />
            )}
          </Card>
          {raw && <RawLogs files={view.files} onClose={() => setRaw(false)} />}
        </>
      )}
    </Scope>
  );
}

function windowNote(view: LogsScreenView): string {
  const shown = view.entries.length < view.matched ? `Showing the newest ${view.entries.length} of ${view.matched} matching events. ` : `${view.matched} matching events. `;
  if (!view.from || !view.to) return shown;
  const range = `from ${humanizeTimestamp(view.from, view.to)} to ${humanizeTimestamp(view.to, view.to)}`;
  return `${shown}${view.truncated ? `The counters describe the latest ${view.counters.total} events, ${range}.` : `The counters describe every event ${range}.`}`;
}

function Row({ entry, asOf }: { entry: LogEntry; asOf: string | null }) {
  const details = Object.keys(entry.details).length > 0;
  return (
    <tr className="align-top">
      <td className="whitespace-nowrap text-muted" title={entry.ts}>{humanizeTimestamp(entry.ts, asOf)}</td>
      <td className="whitespace-nowrap">{entry.component}</td>
      <td><Badge tone={TONE[entry.level] ?? "muted"}>{entry.level}</Badge></td>
      <td className="whitespace-nowrap">{entry.event}</td>
      <td className="max-w-xl break-words">
        {entry.message}
        {details && (
          <details className="mt-1">
            <summary className="cursor-pointer text-muted">Details · run {entry.runId}</summary>
            <pre className="mt-1 whitespace-pre-wrap break-all text-[11px]">{JSON.stringify(entry.details, null, 2)}</pre>
          </details>
        )}
      </td>
    </tr>
  );
}
