"use client";

// Task #728 (Story #719) — functional Onboarding Observability: renders ONLY the four canonical Story #717 read models, read-only.
// Task #736: final body hierarchy (section tabs, KPI strip, source-backed bars, lane drill-down, companion links). This file stays the single
// state/data owner; the presentational pieces live in ./onboarding/. Every number is an API value; the client never derives metrics,
// thresholds or statuses. Each surface loads independently, so one failing endpoint never blanks the others.
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/control";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Card, NoDataState, ErrorState, UnreachableState, type Status, PageHeader, DataTable, type TableColumn } from "@/components/scope-ui";
import { ScreenSettings } from "@/components/ui/settings";
import { AlertSettings } from "@/components/observability/onboarding/alert-settings";
import { MetricsSettings } from "@/components/observability/onboarding/metrics-settings";
import { CompanionLinks } from "@/components/observability/onboarding/companion";
import { KpiCard, NotMeasured, Panel } from "@/components/observability/onboarding/panel";
import { NOT_MEASURED, OnboardingTabs, SECTIONS, SECTION_KPIS, SECTION_SERIES, SECTION_SURFACES, type SectionId } from "@/components/observability/onboarding/sections";
import { CoverageBand, TrendChart } from "@/components/observability/onboarding/trend-chart";
import { fetchObservability, type ObservabilityResult } from "@/lib/observability";
import {
  ALERT_SEVERITIES, ALERT_STATUSES, GLOBAL_METRICS, GRANULARITIES, GROUPABLE_METRICS, LANE_METRICS, RANGE_PRESETS, WORK_GROUPS,
  alertsPath, createLatest, currentCursor, describeMetric, eventsPath, firstPage, formatEt, lanesPath, nextPage, pageNumber, prevPage, resolvePreset,
  segmentLabel, segmentTotals, seriesPath, summaryPath,
  type AlertsData, type CoverageSegment, type Granularity, type LanesData, type MetricValue, type OnboardingEventsData, type PageStack, type RangePresetId, type SeriesData, type SummaryData,
} from "@/lib/onboarding-observability";

const LIMIT = 10;

/** One independent read: a bad combination (builder throws) surfaces as an error state; a newer request always wins. */
function useRead<T>(path: string | null, buildError: string | null, nonce: number): ObservabilityResult<T> | null {
  const [res, setRes] = useState<ObservabilityResult<T> | null>(null);
  const latest = useRef(createLatest()).current;
  useEffect(() => {
    const token = latest.begin();
    if (buildError || !path) { setRes({ state: "error", reason: buildError ?? "no request" }); return; }
    setRes(null);
    fetchObservability<T>(path).then((r) => { if (latest.isCurrent(token)) setRes(r); });
    return () => { latest.begin(); };
  }, [path, buildError, nonce, latest]);
  return res;
}
function build(fn: () => string): { path: string | null; error: string | null } {
  try { return { path: fn(), error: null }; } catch (e) { return { path: null, error: e instanceof Error ? e.message : String(e) }; }
}

function Etime({ utc }: { utc: string }) {
  return <time dateTime={utc} title={`UTC ${utc}`}>{formatEt(utc)}</time>;
}

function Surface<T>({ id, title, result, children }: { id: string; title: string; result: ObservabilityResult<T> | null; children: (data: T) => React.ReactNode }) {
  return (
    <Panel title={title} status={result === null ? "unknown" : (result.state as Status)} statusLabel={result === null ? "loading…" : result.state}>
      <div data-testid={`onb-${id}`} data-state={result === null ? "loading" : result.state}>
        {result === null && <p className="text-sm text-muted">Loading…</p>}
        {result?.state === "unreachable" && <UnreachableState reason={result.reason} />}
        {result?.state === "error" && <ErrorState reason={result.reason} />}
        {result?.state === "no_data" && <NoDataState reason={result.reason} />}
        {result?.state === "ok" && children(result.data)}
      </div>
    </Panel>
  );
}

function SegmentList({ segments, testId }: { segments: CoverageSegment[]; testId: string }) {
  if (segments.length === 0) return <p className="text-xs text-faint" data-testid={testId}>No coverage segments returned.</p>;
  const totals = segmentTotals(segments);
  return (
    <div data-testid={testId}>
      <p className="text-xs text-muted">
        {(Object.keys(totals) as Array<keyof typeof totals>).map((k) => `${segmentLabel(k)}: ${totals[k]}s`).join(" · ")}
      </p>
      <ul className="mt-1 max-h-40 space-y-0.5 overflow-auto text-xs text-muted">
        {segments.map((s, i) => (
          <li key={i} data-state={s.state}>
            <span className="font-medium">{segmentLabel(s.state)}</span> · <Etime utc={s.fromUtc} /> → <Etime utc={s.toUtc} />
            {s.granularitySeconds !== null && <> · {s.granularitySeconds}s</>}{s.reason && <> · {s.reason}</>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Pager({ stack, nextCursor, onChange, testId }: { stack: PageStack; nextCursor: string | null; onChange: (s: PageStack) => void; testId: string }) {
  return (
    <div className="mt-3 flex items-center gap-2 text-xs text-muted" data-testid={testId}>
      <Button variant="outline" size="sm" disabled={pageNumber(stack) === 1} onClick={() => onChange(prevPage(stack))}>Previous</Button>
      <span>Page {pageNumber(stack)}</span>
      <Button variant="outline" size="sm" disabled={!nextCursor} onClick={() => onChange(nextPage(stack, nextCursor))}>Next</Button>
    </div>
  );
}

const field = "px-2 py-1 text-xs";

const LANE_COLUMNS: TableColumn[] = [
  { key: "lane", label: "Lane" },
  { key: "family", label: "Family" },
  { key: "results", label: "Results" },
  { key: "errors", label: "Errors" },
  { key: "busy", label: "Busy" },
  { key: "observed", label: "Observed" },
  { key: "focus", label: "Focus", hideLabel: true },
];
const EVENT_COLUMNS: TableColumn[] = [
  { key: "time", label: "Time" },
  { key: "class", label: "Class" },
  { key: "event", label: "Event" },
  { key: "worker", label: "Worker" },
  { key: "lane", label: "Lane" },
  { key: "posting", label: "Posting" },
  { key: "detail", label: "Detail" },
];
const BUCKET_COLUMNS: TableColumn[] = [
  { key: "start", label: "Bucket start (ET)" },
  { key: "value", label: "Value" },
  { key: "observed", label: "Observed" },
  { key: "coverage", label: "Coverage" },
];

export function OnboardingObservabilityView() {
  const [section, setSection] = useState<SectionId>("overview");
  const [preset, setPreset] = useState<RangePresetId>("24h");
  const [granularity, setGranularity] = useState<Granularity>("hour");
  const [nonce, setNonce] = useState(0);
  const [metric, setMetric] = useState<string>("dequeued");
  const [group, setGroup] = useState("");
  const [lane, setLane] = useState("");
  const [alertStatus, setAlertStatus] = useState("");
  const [alertSeverity, setAlertSeverity] = useState("");
  const [lanePaging, setLanePaging] = useState<{ sig: string; stack: PageStack }>({ sig: "", stack: firstPage() });
  const [alertPaging, setAlertPaging] = useState<{ sig: string; stack: PageStack }>({ sig: "", stack: firstPage() });

  // The window is resolved to explicit UTC instants when the control changes (or on Refresh); ET is only how they are shown.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const range = useMemo(() => resolvePreset(preset, Date.now(), granularity), [preset, granularity, nonce]);
  const laneSig = `${range.fromIso}|${range.toIso}|${lane}`;
  const alertSig = `${range.fromIso}|${range.toIso}|${alertStatus}|${alertSeverity}`;
  const laneStack = lanePaging.sig === laneSig ? lanePaging.stack : firstPage();
  const alertStack = alertPaging.sig === alertSig ? alertPaging.stack : firstPage();

  const summary = build(() => summaryPath(range));
  const series = build(() => seriesPath(range, { metric, group, lane }));
  const lanes = build(() => lanesPath(range, { lane, cursor: currentCursor(laneStack), limit: LIMIT }));
  const alerts = build(() => alertsPath(range, { status: alertStatus, severity: alertSeverity, cursor: currentCursor(alertStack), limit: LIMIT }));
  const events = build(() => eventsPath({ lane: lane || undefined, sinceMinutes: 30, limit: 100 }));
  const summaryR = useRead<SummaryData>(summary.path, summary.error, nonce);
  const seriesR = useRead<SeriesData>(series.path, series.error, nonce);
  const lanesR = useRead<LanesData>(lanes.path, lanes.error, nonce);
  const alertsR = useRead<AlertsData>(alerts.path, alerts.error, nonce);
  const eventsR = useRead<OnboardingEventsData>(events.path, events.error, nonce);

  const onLane = (v: string) => {
    setLane(v);
    // A lane series has its own metric vocabulary and takes no group.
    if (v) { setGroup(""); if (!(LANE_METRICS as readonly string[]).includes(metric)) setMetric("results"); }
    else if (!(GLOBAL_METRICS as readonly string[]).includes(metric)) setMetric("dequeued");
  };
  const metricOptions: readonly string[] = lane ? LANE_METRICS : GLOBAL_METRICS;
  const groupable = !lane && GROUPABLE_METRICS.includes(metric);

  const onSection = (s: SectionId) => {
    setSection(s);
    if (lane) return; // a focused lane keeps its own series vocabulary
    setMetric(SECTION_SERIES[s].metric);
    setGroup(SECTION_SERIES[s].group);
  };
  const surfaces = SECTION_SURFACES[section];
  const current = SECTIONS.find((s) => s.id === section)!;
  const metricSelect = (testId?: string) => (
    <label className="grid gap-1">Metric
      <Select className={field} value={metric} onChange={(e) => { setMetric(e.target.value); if (!GROUPABLE_METRICS.includes(e.target.value)) setGroup(""); }} data-testid={testId}>
        {metricOptions.map((m) => <option key={m} value={m}>{m}</option>)}
      </Select>
    </label>
  );

  const summaryNode = (
    <Surface id="summary" title="Summary" result={summaryR}>
      {(d) => {
        const kpis: Array<[string, string, MetricValue | undefined]> = [
          ...WORK_GROUPS.map((g): [string, string, MetricValue | undefined] => [`dequeued-${g}`, `Dequeued · ${g}`, d.totals.dequeued[g]]),
          ...WORK_GROUPS.map((g): [string, string, MetricValue | undefined] => [`busy-${g}`, `Busy · ${g}`, d.totals.busySeconds[g]]),
          ["slot-utilization", "Slot utilization", d.totals.slotUtilization],
          ["error-rate", "Error rate", d.totals.errorRate],
          ["postings-executed", "Postings executed", d.totals.postingsExecuted],
          ["paced-yields", "Paced yields", d.totals.pacedYields],
          ["errors", "Errors", d.totals.errors],
          ["retrieval-attempts", "Retrieval attempts", d.totals.retrievalAttempts],
          ["retrieval-verified", "Retrieval verified", d.totals.retrievalVerified],
        ];
        const shown = kpis.filter(([id]) => SECTION_KPIS[section].includes(id));
        return (
          <div className="space-y-3">
            {shown.length > 0 && (
              <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5" data-testid="onb-kpi-strip">
                {shown.map(([id, label, m]) => <KpiCard key={id} name={id} label={label} m={m} />)}
              </div>
            )}
            {(section === "overview" || section === "dispositions") && (
              <div data-testid="onb-dispositions" data-kind={d.totals.dispositions === null ? "unavailable" : "value"}>
                <p className="onb-label">Dispositions</p>
                {d.totals.dispositions === null ? <p className="text-sm text-faint">Unavailable (no observed time in range)</p> : (
                  Object.keys(d.totals.dispositions).length === 0 ? <p className="text-sm text-muted">None recorded in range.</p> :
                    <p className="text-sm">{Object.entries(d.totals.dispositions).map(([k, v]) => `${k}: ${v}`).join(" · ")}</p>
                )}
              </div>
            )}
            <div>
              <CoverageBand segments={d.coverage.segments} fromUtc={d.range.fromUtc} toUtc={d.range.toUtc} />
              <p className="mt-1 text-xs text-muted" data-testid="onb-coverage-ratio">
                Coverage: {d.coverage.observedSeconds}s observed of {d.coverage.rangeSeconds}s
                {d.coverage.ratio.value === null ? " (ratio unavailable)" : ` (${d.coverage.ratio.numerator} / ${d.coverage.ratio.denominator})`}
                {" "}· {d.bucketCount} buckets · {d.sources.intervalRows} interval rows, {d.sources.hourlyRollupRows} hourly rollup rows
              </p>
              <details className="mt-1"><summary className="cursor-pointer text-xs text-faint">Coverage segments</summary><SegmentList segments={d.coverage.segments} testId="onb-summary-segments" /></details>
            </div>
          </div>
        );
      }}
    </Surface>
  );

  const seriesNode = (
    <Surface id="series" title="Series" result={seriesR}>
      {(d) => (
        <div>
          <div className="mb-3 flex flex-wrap items-end gap-3 text-xs text-muted">
            {metricSelect("onb-metric")}
            {groupable && (
              <label className="grid gap-1">Group
                <Select className={field} value={group} onChange={(e) => setGroup(e.target.value)} data-testid="onb-group">
                  <option value="">all</option>{WORK_GROUPS.map((g) => <option key={g} value={g}>{g}</option>)}
                </Select>
              </label>
            )}
          </div>
          <p className="mb-2 text-xs text-muted" data-testid="onb-series-meta">
            {d.metric}{d.group ? ` · ${d.group}` : ""}{d.lane ? ` · lane ${d.lane}` : ""} · {d.granularity} · {d.buckets.length} buckets · {d.coverage.observedSeconds}s observed of {d.coverage.rangeSeconds}s
          </p>
          {d.buckets.length === 0 && <p className="text-sm text-muted" data-testid="onb-series-empty">No buckets in this range.</p>}
          <TrendChart buckets={d.buckets} metric={d.metric} />
          <details className="mt-3"><summary className="cursor-pointer text-xs text-faint">Bucket table ({d.buckets.length})</summary><SeriesTable d={d} /></details>
        </div>
      )}
    </Surface>
  );

  const lanesNode = (
    <Surface id="lanes" title={lane ? `Lanes · focused on ${lane}` : "Lanes"} result={lanesR}>
      {(d) => (
        <div>
          {lane && <Button variant="outline" size="sm" className="mb-2" onClick={() => onLane("")} data-testid="onb-lane-clear">Clear lane focus</Button>}
          {d.lanes.length === 0 ? <p className="text-sm text-muted" data-testid="onb-lanes-empty">No lanes with activity in this range.</p> : (
            <DataTable columns={LANE_COLUMNS} density="compact">
                  {d.lanes.map((l) => (
                    <tr key={l.lane} data-testid="onb-lane-row" data-lane={l.lane}>
                      <td className="font-medium">{l.lane}{!l.itemized && <span className="ml-1 text-faint">(not itemized)</span>}</td>
                      <td>{l.family}</td>
                      <td className="tabular-nums">{l.results} {l.units.results}</td>
                      <td className="tabular-nums">{l.errors} {l.units.errors}</td>
                      <td className="tabular-nums">{l.busySeconds} {l.units.busySeconds}</td>
                      <td className="tabular-nums">{l.coverage.observedSeconds}s</td>
                      <td><Button variant="outline" size="sm" onClick={() => { onLane(l.lane); }} aria-label={`Focus lane ${l.lane}`} data-testid="onb-lane-focus">Focus</Button></td>
                    </tr>
                  ))}
            </DataTable>
          )}
          <Pager stack={laneStack} nextCursor={d.nextCursor} onChange={(s) => setLanePaging({ sig: laneSig, stack: s })} testId="onb-lanes-pager" />
        </div>
      )}
    </Surface>
  );

  const eventsNode = (
    <Surface id="events" title={lane ? `Live transitions · ${lane}` : "Live transitions"} result={eventsR}>
      {(d) => (
        <div>
          <p className="mb-2 text-xs text-muted" data-testid="onb-events-meta">
            Last 30 minutes · {d.events.length} shown · {d.totalMatched} matched · diagnostic evidence only
          </p>
          {d.events.length === 0 ? <p className="text-sm text-muted" data-testid="onb-events-empty">No onboarding transitions matched.</p> : (
            <DataTable columns={EVENT_COLUMNS} density="compact" className="max-h-[32rem]" data-testid="onb-events-table">
                  {d.events.map((e, i) => {
                    const detail = [
                      e.stage && `stage=${e.stage}`,
                      e.action && `action=${e.action}`,
                      e.disposition && `result=${e.disposition}`,
                      e.reason && `reason=${e.reason}`,
                      e.httpStatus !== null && `http=${e.httpStatus}`,
                      e.retryAfterSeconds !== null && `retry-after=${e.retryAfterSeconds}s`,
                      e.nextRetryAt && `next=${formatEt(e.nextRetryAt)}`,
                    ].filter(Boolean).join(" · ");
                    return (
                      <tr key={`${e.ts}-${e.runId}-${e.event ?? "event"}-${e.postingId ?? i}-${i}`} data-testid="onb-event-row">
                        <td className="whitespace-nowrap"><Etime utc={e.ts} /></td>
                        <td>{e.workerClass ?? "—"}</td>
                        <td className="font-medium">{e.event ?? "—"}</td>
                        <td>{e.workerId ?? "—"}</td>
                        <td>{e.lane ?? "—"}</td>
                        <td className="tabular-nums">{e.postingId ?? "—"}</td>
                        <td>
                          <span>{detail || "—"}</span>
                          <details className="inline-block ml-2 align-top"><summary className="cursor-pointer text-faint">raw</summary><pre className="max-w-[36rem] overflow-auto text-[10px]">{JSON.stringify(e.metadata, null, 2)}</pre></details>
                        </td>
                      </tr>
                    );
                  })}
            </DataTable>
          )}
        </div>
      )}
    </Surface>
  );

  const alertsNode = (
    <Surface id="alerts" title="Alerts" result={alertsR}>
      {(d) => (
        <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-3 text-xs text-muted">
            <label className="grid gap-1">Status
              <Select className={field} value={alertStatus} onChange={(e) => setAlertStatus(e.target.value)} data-testid="onb-alert-status">
                <option value="">all</option>{ALERT_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            </label>
            <label className="grid gap-1">Severity
              <Select className={field} value={alertSeverity} onChange={(e) => setAlertSeverity(e.target.value)} data-testid="onb-alert-severity">
                <option value="">all</option>{ALERT_SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            </label>
          </div>
          <div data-testid="onb-alerts-current">
            <p className="onb-label">Current state (latest evaluation — not limited to the selected range)</p>
            {d.current.length === 0 ? <p className="text-sm text-muted">No current alert state matches.</p> : (
              <ul className="mt-1 space-y-1 text-xs text-muted">
                {d.current.map((a) => (
                  <li key={a.alertKey} data-alert={a.alertKey} data-state={a.state} data-severity={a.severity}>
                    <span className="font-medium">{a.alertKey}</span> · {a.state} · {a.severity} · since <Etime utc={a.sinceUtc} />{a.reason && <> · {a.reason}</>}
                    <details><summary className="cursor-pointer text-faint">evidence</summary><pre className="overflow-auto text-[11px]">{JSON.stringify(a.evidence, null, 2)}</pre></details>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div data-testid="onb-alerts-history">
            <p className="onb-label">Transition history in the selected range (newest first)</p>
            {d.history.length === 0 ? <p className="text-sm text-muted" data-testid="onb-history-empty">No transitions in this range.</p> : (
              <ul className="mt-1 space-y-1 text-xs text-muted">
                {d.history.map((h) => (
                  <li key={h.id} data-testid="onb-history-row" data-id={h.id}>
                    <Etime utc={h.atUtc} /> · <span className="font-medium">{h.alertKey}</span> · {h.fromState ?? "—"} → {h.toState} · {h.severity}{h.reason && <> · {h.reason}</>}
                  </li>
                ))}
              </ul>
            )}
            <Pager stack={alertStack} nextCursor={d.nextCursor} onChange={(s) => setAlertPaging({ sig: alertSig, stack: s })} testId="onb-alerts-pager" />
          </div>
        </div>
      )}
    </Surface>
  );
  const nodes = { summary: summaryNode, series: seriesNode, lanes: lanesNode, alerts: alertsNode, events: eventsNode };
  const nm = NOT_MEASURED[section];

  return (
    <div className="space-y-4" data-testid="onboarding-observability" data-section={section}>
      <PageHeader
        eyebrow={
          <nav aria-label="Breadcrumb">
            <Link href="/observability" className="hover:text-landing" data-testid="onb-back">Observability</Link>
            <span aria-hidden> › </span><span className="text-landing" aria-current="page">Onboarding</span>
          </nav>
        }
        title={<span data-testid="onb-title">{section === "overview" ? "Onboarding Overview" : `Onboarding · ${current.label}`}</span>}
        subtitle="Deep operational analytics for worker onboarding, execution and system performance."
        actions={
          <>
            <p className="text-xs text-faint" data-testid="onb-range-echo">
              {formatEt(range.fromIso)} → {formatEt(range.toIso)} <span title={`${range.fromIso} → ${range.toIso}`}>(UTC requested)</span>
            </p>
            <ScreenSettings title="Onboarding metrics settings" hash="onboarding-observability"><MetricsSettings /><AlertSettings /></ScreenSettings>
          </>
        }
      />

      <OnboardingTabs value={section} onChange={onSection} />

      <Card>
        <div className="flex flex-wrap items-end gap-3 text-xs text-muted">
          <label className="grid gap-1">Period
            <Select className={field} value={preset} onChange={(e) => setPreset(e.target.value as RangePresetId)} data-testid="onb-period">
              {RANGE_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </Select>
          </label>
          <label className="grid gap-1">Granularity
            <Select className={field} value={granularity} onChange={(e) => setGranularity(e.target.value as Granularity)} data-testid="onb-granularity">
              {GRANULARITIES.map((g) => <option key={g} value={g}>{g}</option>)}
            </Select>
          </label>
          <label className="grid gap-1">Lane
            <Input className={field} value={lane} onChange={(e) => onLane(e.target.value.trim())} placeholder="all lanes" list="onb-lane-options" data-testid="onb-lane" />
            <datalist id="onb-lane-options">{lanesR?.state === "ok" && lanesR.data.lanes.map((l) => <option key={l.lane} value={l.lane} />)}</datalist>
          </label>
          <Button onClick={() => setNonce((n) => n + 1)} variant="outline" data-testid="onb-refresh">
            <RefreshCw className="size-3.5" aria-hidden />Refresh
          </Button>
        </div>
      </Card>

      <div role="tabpanel" id="onb-tabpanel" aria-labelledby={`onb-tab-${section}`} className="space-y-4" data-testid="onb-tabpanel">
        {surfaces.map((s) => <div key={s}>{nodes[s]}</div>)}
        {seriesR?.state !== "ok" && surfaces.includes("series") && (
          // The series controls must stay reachable even while that surface is loading or failed.
          <div className="flex flex-wrap items-end gap-3 text-xs text-muted" data-testid="onb-series-controls-fallback">{metricSelect()}</div>
        )}
        <NotMeasured title={nm.title} items={nm.items} testId="onb-not-measured" />
      </div>

      <CompanionLinks />
    </div>
  );
}

function SeriesTable({ d }: { d: SeriesData }) {
  return (
    <div>
      {d.buckets.length === 0 ? null : (
        <DataTable columns={BUCKET_COLUMNS} density="compact" className="max-h-96">
              {d.buckets.map((b) => {
                const v = describeMetric(b.metric);
                const states = [...new Set(b.segments.map((s) => s.state))];
                return (
                  <tr key={b.bucketStartUtc} data-testid="onb-series-row" data-kind={v.kind} data-start={b.bucketStartUtc}>
                    <td><Etime utc={b.bucketStartUtc} /></td>
                    <td className="tabular-nums">
                      {v.kind === "unavailable" ? <span className="text-faint">Unavailable ({v.reason})</span> : <>{v.text} {v.unit}{v.kind === "observed_zero" && <span className="ml-1 text-faint">observed zero</span>}{v.fraction && <span className="ml-1 text-faint">({v.fraction})</span>}</>}
                    </td>
                    <td className="tabular-nums">{b.observedSeconds}s / {b.windowSeconds}s</td>
                    <td>{states.length === 0 ? "—" : states.map(segmentLabel).join(", ")}</td>
                  </tr>
                );
              })}
        </DataTable>
      )}
      <div className="mt-3"><SegmentList segments={d.coverage.segments} testId="onb-series-segments" /></div>
    </div>
  );
}
