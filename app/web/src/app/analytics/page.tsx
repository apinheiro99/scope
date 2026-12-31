import Link from "next/link";
import { Card, DataTable, Scope, PageHeader } from "@/components/scope-ui";
import { buttonVariants } from "@/components/ui/button";
import { seedScreenSnapshot } from "@/lib/screen-seed";

export const dynamic = "force-dynamic";

type Count = { label: string; count: number };
/** Mirror of src/analytics/overview.ts (the web cannot import src/). */
type Analytics = {
  days: number;
  total: number;
  open: number;
  sources: string[];
  daily: { day: string; counts: number[] }[];
  match: { bands: Count[]; scored: number; unscored: number };
  companies: Count[];
  titles: Count[];
  locations: Count[];
  age: Count[];
  applications: Count[];
};

const PERIODS = [7, 30, 90];
// The four named sources take the theme colors; "Other" is neutral.
const SERIES = ["bg-brand", "bg-dash-ok", "bg-dash-warn", "bg-dash-info"];
const seriesColor = (name: string, i: number) => (name === "Other" ? "bg-foreground/30" : SERIES[i]);

export default async function AnalyticsPage({ searchParams }: { searchParams: Promise<{ days?: string }> }) {
  const requested = Number((await searchParams).days);
  const days = PERIODS.includes(requested) ? requested : 30;
  const data = (await seedScreenSnapshot<Analytics>("analytics", { days }))?.view;

  return (
    <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <PageHeader
        title="Analytics"
        subtitle={<>Postings first seen in the last {days} days (UTC).</>}
        actions={
          <nav aria-label="Period" className="flex gap-1">
            {PERIODS.map((p) => (
              <Link key={p} href={`/analytics?days=${p}`} aria-current={p === days ? "page" : undefined}
                className={buttonVariants({ variant: p === days ? "soft" : "ghost", size: "sm" })}>
                {p} days
              </Link>
            ))}
          </nav>
        }
      />
      {data ? <Report data={data} /> : <p className="mt-6 text-sm text-muted">Analytics could not be loaded from the SCOPE API.</p>}
    </Scope>
  );
}

function Report({ data }: { data: Analytics }) {
  return (
    <>
      <div className="mt-6 grid gap-4 sm:grid-cols-3">
        <Stat value={data.total} label="new postings" />
        <Stat value={Math.round(data.total / data.days)} label="per day on average" />
        <Stat value={data.open} label="not expired" />
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Panel title="New postings per day, by source" className="lg:col-span-2">
          {data.total ? <Daily data={data} /> : <Empty>No new postings in this period.</Empty>}
        </Panel>
        <Panel title="Match with the active resume">
          {data.match.scored ? (
            <>
              <Bars rows={data.match.bands} />
              {data.match.unscored > 0 && <p className="mt-3 text-xs text-muted">{data.match.unscored} postings have no match result yet.</p>}
            </>
          ) : <Empty>No match results for this period yet.</Empty>}
        </Panel>
        <Panel title="Age of postings not expired">
          {data.open ? <Bars rows={data.age} /> : <Empty>No open postings in this period.</Empty>}
        </Panel>
        {([["Companies", data.companies], ["Titles", data.titles], ["Locations", data.locations]] as const).map(([title, rows]) => (
          <Panel key={title} title={title}>
            {rows.length ? <Bars rows={rows} /> : <Empty>Nothing recorded in this period.</Empty>}
          </Panel>
        ))}
        <Panel title="Your applications in this period">
          {data.applications.length ? <Bars rows={data.applications} /> : <Empty>No application tracked in this period.</Empty>}
        </Panel>
      </div>
    </>
  );
}

function Stat({ value, label }: { value: number; label: string }) {
  return (
    <Card className="p-4">
      <div className="text-3xl font-semibold tabular-nums">{value.toLocaleString("en-US")}</div>
      <div className="mt-1 text-xs text-muted">{label}</div>
    </Card>
  );
}

function Panel({ title, className, children }: { title: string; className?: string; children: React.ReactNode }) {
  return (
    <Card as="section" className={`min-w-0 ${className ?? ""}`}>
      <h2 className="mb-4 text-sm font-semibold">{title}</h2>
      {children}
    </Card>
  );
}

const Empty = ({ children }: { children: React.ReactNode }) => <p className="text-sm text-muted">{children}</p>;

function Daily({ data }: { data: Analytics }) {
  const max = Math.max(1, ...data.daily.map((d) => d.counts.reduce((a, b) => a + b, 0)));
  return (
    <>
      <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
        {data.sources.map((s, i) => (
          <li key={s} className="flex items-center gap-1.5"><span className={`size-2.5 rounded-sm ${seriesColor(s, i)}`} />{s}</li>
        ))}
      </ul>
      <div className="text-xs text-faint">{max.toLocaleString("en-US")}</div>
      <div className="flex h-48 items-stretch gap-[2px] border-b border-t">
        {data.daily.map((d) => (
          <div key={d.day} className="flex min-w-0 flex-1 flex-col-reverse gap-[2px]"
            title={`${d.day}\n${data.sources.map((s, i) => `${s}: ${d.counts[i]}`).join("\n")}`}>
            {d.counts.map((n, i) => n > 0 && <div key={data.sources[i]} className={seriesColor(data.sources[i], i)} style={{ height: `${(n / max) * 100}%` }} />)}
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-xs text-faint"><span>{data.daily[0].day}</span><span>{data.daily.at(-1)!.day}</span></div>
      <details className="mt-3 text-xs">
        <summary className="cursor-pointer text-muted">Show as table</summary>
        <DataTable
          density="compact"
          className="mt-2 max-h-64"
          columns={[{ key: "day", label: "Day" }, ...data.sources.map((s) => ({ key: s, label: s, align: "right" as const }))]}
        >
          {data.daily.map((d) => <tr key={d.day}><td>{d.day}</td>{d.counts.map((n, i) => <td key={data.sources[i]} className="text-right tabular-nums">{n}</td>)}</tr>)}
        </DataTable>
      </details>
    </>
  );
}

function Bars({ rows }: { rows: Count[] }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <ul className="space-y-2">
      {rows.map((r) => (
        <li key={r.label} className="flex items-center gap-3 text-sm">
          <span className="w-52 shrink-0 truncate max-sm:w-32 text-muted" title={r.label}>{r.label}</span>
          <span className="h-4 flex-1">
            <span className="block h-full rounded-r bg-brand" style={{ width: `${(r.count / max) * 100}%` }} />
          </span>
          <span className="w-14 shrink-0 text-right tabular-nums">{r.count.toLocaleString("en-US")}</span>
        </li>
      ))}
    </ul>
  );
}
