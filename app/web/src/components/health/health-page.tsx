"use client";

// Health Center v2 — the actionable layer over operational issues. Distinct
// from Observability (low-level API/JSON status): this screen answers "what
// is wrong, why does it matter, and what do I do" in plain language, and
// always shows every monitored system, not only the broken ones.
// Story "Improve Health Center status table and actionable diagnostics"
// (Taiga #366), superseding the issues-only v1 (Taiga #357).
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { useEffect, useRef, useState } from "react";
import { Card, Scope, PageHeader, StatusBadge, DataTable, type TableColumn } from "@/components/scope-ui";
import type { PipelineComponentsData } from "@/lib/observability";
import { sectionResult } from "@/lib/screen-snapshot";
import type { HealthView } from "@/lib/screen-views";
import { ScreenFreshness, ScreenSnapshotProvider, useScreenSnapshot } from "@/components/screen/screen-snapshot";
import { humanizeTimestamp, rawTimestamp } from "@/lib/format-time";
import { RunningBadge } from "@/components/running-badge";
import { DASH_ROW_HOVER_CLASS } from "@/lib/dashboard-card";
import { DialogShell } from "@/components/ui/dialog-shell";
import { PipelineComponentsCard } from "@/components/health/pipeline-components-card";
import { RenewAccessButton } from "@/components/health/renew-access-button";
import { describeOAuthResult, type OAuthResultView } from "@/lib/gmail-oauth-result";
import { DISABLED_LABEL, presentationFor } from "@/lib/status-canon";
import {
  AUTHORIZE_GMAIL_ACTION,
  rawStatusOf,
  type HealthIssue,
  type HealthSeverity,
  type MonitoredSystem,
} from "@/lib/health-issues";

// Every label/icon/color below comes from lib/status-canon.ts's
// presentationFor() — the same source Dashboard and Config use — so Health
// never renders anything that differs for the same underlying status. A
// disabled system is not monitored: "idle" resolves to the neutral Disabled
// presentation, never Healthy.
function styleFor(system: Pick<MonitoredSystem, "severity" | "disabled">) {
  const p = presentationFor(rawStatusOf(system));
  return { label: p.label, classes: `border ${p.classes}`, Icon: p.Icon };
}

function OAuthResultBanner({ result, onDismiss }: { result: OAuthResultView; onDismiss: () => void }) {
  const p = presentationFor(result.tone === "success" ? "ok" : result.tone === "warning" ? "attention" : "error");
  return (
    <Card variant={OAUTH_CARD[result.tone]} role="status" data-testid="gmail-oauth-result" className="mt-6 flex items-start gap-3 px-4 py-3">
      <p.Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold">{result.title}</p>
        <p className="mt-0.5 text-xs">{result.body}</p>
      </div>
      <button type="button" onClick={onDismiss} aria-label="Dismiss" className="shrink-0 text-xs font-medium underline">Dismiss</button>
    </Card>
  );
}

const OAUTH_CARD = { success: "good", warning: "warn", error: "bad" } as const;

const HERO_TONE: Record<HealthSeverity, BadgeTone> = { ok: "good", attention: "warn", error: "bad", unknown: "muted" };

function HeroPill({ label, count, tone }: { label: string; count: number; tone: HealthSeverity | "monitored" }) {
  return (
    <Badge size="md" tone={tone === "monitored" ? "muted" : HERO_TONE[tone]}>
      {label} · {count}
    </Badge>
  );
}

type LogEntry = { ts: string; level: string; component?: string; runId?: string; step?: string; message: string; metadata?: Record<string, unknown>; error?: unknown };
type LogState = {
  loading: boolean;
  error: string | null;
  structured: boolean;
  lines: string[];
  entries: LogEntry[];
  failedLineIndex: number;
  path: string | null;
};
const EMPTY_LOG_STATE: LogState = { loading: true, error: null, structured: false, lines: [], entries: [], failedLineIndex: -1, path: null };

/** Embedded, single-panel issue drawer (no drawer-on-drawer). Fetches and
 *  renders the relevant log excerpt inline — there is no separate "View
 *  log" button/panel (Taiga #375). */
function IssueDrawer({ issue, onClose, onRenewed }: { issue: HealthIssue; onClose: () => void; onRenewed: (view: OAuthResultView) => void }) {
  const [log, setLog] = useState<LogState>(EMPTY_LOG_STATE);
  const logBoxRef = useRef<HTMLDivElement>(null);

  // Logs stay oldest -> newest; once loaded, jump to the end so the most
  // recent events are what the operator sees first.
  useEffect(() => {
    const box = logBoxRef.current;
    if (!log.loading && box) box.scrollTop = box.scrollHeight;
  }, [log]);

  useEffect(() => {
    if (!issue.logQuery) {
      setLog({ ...EMPTY_LOG_STATE, loading: false });
      return;
    }
    let cancelled = false;
    setLog({ ...EMPTY_LOG_STATE });
    fetch(`/api/health/log?${issue.logQuery}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((body) => {
        if (cancelled) return;
        if (body.status === "ok") {
          setLog({
            loading: false,
            error: null,
            structured: Boolean(body.data.structured),
            lines: body.data.lines ?? [],
            entries: body.data.entries ?? [],
            failedLineIndex: body.data.failedLineIndex ?? -1,
            path: body.data.path ?? null,
          });
        } else {
          setLog({ ...EMPTY_LOG_STATE, loading: false, error: body.reason || "Could not load log" });
        }
      })
      .catch((err) => !cancelled && setLog({ ...EMPTY_LOG_STATE, loading: false, error: err instanceof Error ? err.message : "Could not load log" }));
    return () => {
      cancelled = true;
    };
  }, [issue.logQuery, issue.runId, issue.finishedAt, issue.lastRunAt]);

  return (
    <DialogShell title={issue.title} onClose={onClose} maxWidthClassName="max-w-[600px]">
        <dl className="space-y-3 text-sm">
          <div className="flex items-center gap-2">
            <dt className="w-36 shrink-0 font-medium text-dash-fg">Severity</dt>
            <dd><StatusBadge status={rawStatusOf(issue)} size="sm" /></dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-36 shrink-0 font-medium text-dash-fg">Last run</dt>
            <dd className="text-dash-muted" title={rawTimestamp(issue.lastRunAt)}>{issue.disabled ? "—" : humanizeTimestamp(issue.lastRunAt)}</dd>
          </div>
          {issue.provider && (
            <div className="flex gap-2">
              <dt className="w-36 shrink-0 font-medium text-dash-fg">Provider</dt>
              <dd className="text-dash-muted">{issue.provider}</dd>
            </div>
          )}
          {issue.runId && (
            <div className="flex gap-2">
              <dt className="w-36 shrink-0 font-medium text-dash-fg">Run ID</dt>
              <dd className="text-dash-muted font-mono text-xs">{issue.runId}</dd>
            </div>
          )}
          {issue.startedAt && (
            <div className="flex gap-2">
              <dt className="w-36 shrink-0 font-medium text-dash-fg">Started</dt>
              <dd className="text-dash-muted" title={rawTimestamp(issue.startedAt)}>{humanizeTimestamp(issue.startedAt)}</dd>
            </div>
          )}
          {issue.finishedAt && (
            <div className="flex gap-2">
              <dt className="w-36 shrink-0 font-medium text-dash-fg">Finished</dt>
              <dd className="text-dash-muted" title={rawTimestamp(issue.finishedAt)}>{humanizeTimestamp(issue.finishedAt)}</dd>
            </div>
          )}
          <div className="flex gap-2"><dt className="w-36 shrink-0 font-medium text-dash-fg">Impact</dt><dd className="text-dash-muted">{issue.impact}</dd></div>
          {issue.severity !== "ok" && (
            <>
              <div className="flex gap-2"><dt className="w-36 shrink-0 font-medium text-dash-fg">Diagnosis</dt><dd className="text-dash-muted">{issue.diagnosis}</dd></div>
              {issue.diagnosisExplanation && (
                <div className="flex gap-2">
                  <dt className="w-36 shrink-0 font-medium text-dash-fg"></dt>
                  <dd className="text-xs text-dash-muted">{issue.diagnosisExplanation}</dd>
                </div>
              )}
            </>
          )}
        </dl>

        <div className="mt-5 flex flex-wrap gap-2">
          {issue.actions.map((action) =>
            action.disabled ? (
              <Button key={action.label} disabled title={action.disabledReason} variant="outline" size="sm">
                {action.label} — Not wired yet
              </Button>
            ) : action.intent === "renew-email-access" ? (
              <RenewAccessButton key={action.label} label={action.label} onFinished={onRenewed} />
            ) : (
              <a
                key={action.label}
                href={action.href}
                className={buttonVariants({ variant: action.kind === "primary" ? "primary" : "outline", size: "sm" })}
              >
                {action.label}
              </a>
            ),
          )}
        </div>

        {issue.logQuery && (
          <div className="mt-6">
            <h3 className="text-sm font-semibold text-dash-fg">Log excerpt</h3>
            <p className="mt-1 text-xs text-dash-muted">{log.path ?? "Loading…"} — ERROR/CRITICAL/FAILED lines highlighted.</p>
            <Card ref={logBoxRef} className="mt-2 max-h-80 flex-1 overflow-auto p-3 font-mono text-xs">
              {log.loading && <p className="text-dash-muted">Loading…</p>}
              {log.error && <p className="text-dash-error">{log.error}</p>}
              {!log.loading && !log.error && log.structured && (
                <div className="space-y-1">
                  {log.entries.map((e, i) => {
                    const bad = e.level === "ERROR" || e.level === "CRITICAL";
                    return (
                      <div key={i} className={bad ? "rounded bg-dash-error-bg px-1.5 py-1 text-dash-error" : "px-1.5 py-1 text-dash-fg"}>
                        <span className="font-semibold">{e.level}</span> <span className="text-dash-muted">{humanizeTimestamp(e.ts)}</span> <span className="text-dash-muted">[{e.step}]</span> {e.message}
                        {e.metadata && Object.keys(e.metadata).length > 0 && (
                          <details className="mt-0.5">
                            <summary className="cursor-pointer text-dash-muted">metadata</summary>
                            <pre className="whitespace-pre-wrap break-words text-[11px] text-dash-muted">{JSON.stringify(e.metadata, null, 2)}</pre>
                          </details>
                        )}
                      </div>
                    );
                  })}
                  {log.entries.length === 0 && <p className="text-dash-muted">No structured log available for this run.</p>}
                </div>
              )}
              {!log.loading && !log.error && !log.structured && (
                <>
                  {log.lines.map((line, i) => (
                    <div key={i} className={i === log.failedLineIndex ? "bg-dash-error-bg text-dash-error" : "text-dash-fg"}>
                      {line}
                    </div>
                  ))}
                  {log.lines.length === 0 && <p className="text-dash-muted">Log is empty.</p>}
                </>
              )}
            </Card>
          </div>
        )}
    </DialogShell>
  );
}

const COLUMNS: TableColumn[] = [
  { key: "system", label: "System" },
  { key: "status", label: "Status" },
  { key: "last-run", label: "Last run" },
  { key: "next-run", label: "Next run" },
  { key: "impact", label: "Impact" },
  { key: "diagnosis", label: "Diagnosis" },
];

function SystemRow({ system, onOpenIssue }: { system: MonitoredSystem; onOpenIssue: (system: MonitoredSystem) => void }) {
  const style = styleFor(system);
  return (
    <tr
      id={system.anchor}
      onClick={() => onOpenIssue(system)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpenIssue(system);
        }
      }}
      tabIndex={0}
      aria-label={`${system.name}: ${style.label}. Open details and logs`}
      className={`scroll-mt-24 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dash-primary ${DASH_ROW_HOVER_CLASS}`}
    >
      <td className="text-sm font-medium text-dash-fg">
        {system.name}
        {system.provider && <span className="ml-1.5 text-[11px] font-normal text-dash-muted">Provider: {system.provider}</span>}
      </td>
      <td>
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <StatusBadge status={rawStatusOf(system)} size="sm" />
          {system.running && <RunningBadge startedAt={system.running.startedAt} runId={system.running.runId} />}
        </span>
      </td>
      <td className="text-xs whitespace-nowrap text-dash-muted" title={rawTimestamp(system.lastRunAt)}>{system.disabled ? "—" : humanizeTimestamp(system.lastRunAt)}</td>
      <td className="text-xs whitespace-nowrap text-dash-muted">{system.nextRun}</td>
      <td className="max-w-[18rem] truncate text-xs text-dash-muted" title={system.impact}>{system.impact}</td>
      <td className="max-w-[18rem] truncate text-xs text-dash-muted">{system.issue ? system.issue.diagnosis : "—"}</td>
    </tr>
  );
}

/** Stacked-card rendering of the same monitored-system row, used below the
 *  `sm` breakpoint instead of squeezing the table. */
function SystemCard({ system, onOpenIssue }: { system: MonitoredSystem; onOpenIssue: (system: MonitoredSystem) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpenIssue(system)}
      className={`flex w-full flex-col gap-2 rounded-lg border border-dash-border bg-dash-card p-3 text-left transition ${DASH_ROW_HOVER_CLASS}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-dash-fg">
          {system.name}
          {system.provider && <span className="ml-1.5 text-[11px] font-normal text-dash-muted">Provider: {system.provider}</span>}
        </span>
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <StatusBadge status={rawStatusOf(system)} size="sm" />
          {system.running && <RunningBadge startedAt={system.running.startedAt} runId={system.running.runId} />}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-dash-muted">
        <div>Last run: {system.disabled ? "—" : humanizeTimestamp(system.lastRunAt)}</div>
        <div>Next run: {system.nextRun}</div>
      </div>
      <p className="text-xs text-dash-muted">{system.impact}</p>
    </button>
  );
}

// Systems with a real structured JSONL log (logs/<component>-YYYY-MM-DD.jsonl) — the
// Health drawer shows a log excerpt for these even when healthy, so "no
// current problem" never reads as "no evidence available" (Story #405).
const STRUCTURED_LOG_SYSTEMS: Record<string, string> = { "email-intake": "component=email-intake" };

function toIssue(system: MonitoredSystem): HealthIssue {
  if (system.issue) return system.issue;
  // Healthy/read-only detail — no diagnosis and no fix actions (Gmail access can always be renewed), but still a
  // real log excerpt when this system has a structured log source.
  return {
    id: system.id,
    source: system.name,
    provider: system.provider,
    severity: system.severity,
    title: system.disabled ? `${system.name} is disabled` : system.severity === "ok" ? `${system.name} is healthy` : `${system.name} status unavailable`,
    impact: system.impact,
    evidence: system.evidence,
    lastRunAt: system.lastRunAt,
    diagnosis: "Not identified yet",
    matchedEvidence: ["None"],
    anchor: system.anchor,
    logQuery: STRUCTURED_LOG_SYSTEMS[system.id] ?? null,
    actions: system.id === "email-intake" ? [AUTHORIZE_GMAIL_ACTION] : [],
    runId: system.running?.runId ?? null,
    startedAt: system.running?.startedAt ?? null,
    disabled: system.disabled,
  };
}


export function HealthPage() {
  return (
    <ScreenSnapshotProvider screen="health">
      <HealthBody />
    </ScreenSnapshotProvider>
  );
}

// Story #880: the backend composes the issues, the monitored systems, the overview counts and the pipeline components as
// ONE snapshot; this page renders it and keeps only local interaction state (open drawer, deep link, OAuth banner).
function HealthBody() {
  const { view, reload } = useScreenSnapshot<HealthView>();
  const [openId, setOpenId] = useState<string | null>(null);
  const [pendingIssueParam, setPendingIssueParam] = useState<string | null>(null);
  const [oauthResult, setOauthResult] = useState<OAuthResultView | null>(null);

  // Deep-link support: /observability/health?issue=email-intake (or a #hash for backward
  // compat) opens the right drawer on mount, including a hard reload — read
  // directly from window.location rather than useSearchParams, so no
  // Suspense boundary is required for this client-only concern.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("issue");
    const fromHash = window.location.hash ? window.location.hash.slice(1) : null;
    const target = fromQuery || fromHash;
    if (target) setPendingIssueParam(target);
  }, []);

  const systems = view?.systems ?? [];
  const openSystem = openId ? systems.find((s) => s.id === openId) : undefined;
  const openIssue = openSystem ? toIssue(openSystem) : null;
  // Taiga #520: the counts come from the snapshot's `overview`, computed by the backend over ALL monitored systems
  // (healthy ones included), never from the problems-only issue list.
  const counts = view?.overview.counts ?? { critical: 0, attention: 0, unknown: 0, healthy: 0, disabled: 0 };
  const heroTone = view?.overview.tone ?? "unknown";
  const heroTitle = view?.overview.title ?? "Checking systems…";
  const unknownCount = counts.unknown;

  useEffect(() => {
    // Wait for the first snapshot: matching before it lands has no real systems to open.
    if (!pendingIssueParam || view === null) return;
    const match = systems.find((s) => s.anchor === pendingIssueParam || s.id === pendingIssueParam);
    if (match) {
      setOpenId(match.id);
    } else {
      document.getElementById(pendingIssueParam)?.scrollIntoView({ block: "center" });
    }
    setPendingIssueParam(null);
  }, [pendingIssueParam, systems, view]);

  return (
    <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <PageHeader
        tone={heroTone}
        title={heroTitle}
        actions={<ScreenFreshness />}
      >
        <div className="flex flex-wrap justify-center gap-2">
          <HeroPill label="Critical" count={counts.critical} tone="error" />
          <HeroPill label="Attention" count={counts.attention} tone="attention" />
          <HeroPill label="Healthy" count={counts.healthy} tone="ok" />
          {counts.disabled > 0 && <Badge>{DISABLED_LABEL} · {counts.disabled}</Badge>}
          {unknownCount > 0 && <HeroPill label="Unknown status" count={unknownCount} tone="unknown" />}
          <HeroPill label="Monitored" count={Object.values(counts).reduce((sum, n) => sum + n, 0)} tone="monitored" />
        </div>
      </PageHeader>

      {oauthResult && <OAuthResultBanner result={oauthResult} onDismiss={() => setOauthResult(null)} />}

      <PipelineComponentsCard result={view ? sectionResult(view.pipelineComponents as { status: "ok"; data: PipelineComponentsData }) : null} onFixed={() => void reload()} />

      <Card className="mt-6 p-0">
        <div className="border-b border-dash-border px-4 py-3">
          <h2 className="text-sm font-semibold text-dash-fg">Monitored systems</h2>
          <p className="mt-0.5 text-xs text-dash-muted">Click a row to view details and logs.</p>
        </div>

        {/* Desktop/tablet: full table, real breakpoint at md. Mobile: stacked
            cards instead of a crushed table. */}
        <div className="hidden md:block">
          <DataTable columns={COLUMNS}>
              {systems.map((s) => (
                <SystemRow key={s.id} system={s} onOpenIssue={(sys) => setOpenId(sys.id)} />
              ))}
          </DataTable>
        </div>
        <div className="flex flex-col gap-2 p-3 md:hidden">
          {systems.map((s) => (
            <SystemCard key={s.id} system={s} onOpenIssue={(sys) => setOpenId(sys.id)} />
          ))}
        </div>
      </Card>

      {openIssue && <IssueDrawer issue={openIssue} onClose={() => setOpenId(null)} onRenewed={(view) => { setOauthResult(view); void reload(); }} />}
    </Scope>
  );
}
