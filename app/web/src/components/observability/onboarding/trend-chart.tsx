import "./onboarding.css";
import { describeMetric, formatEt, segmentLabel, type CoverageSegment, type SegmentState, type SeriesBucket } from "@/lib/onboarding-observability";

const W = 600, H = 120;

/** Bar per canonical bucket, scaled to the largest observed value (a scale, never a derived metric).
 *  A bucket with no value is a hatched gap bar; an observed zero is a grey baseline mark; the two are never drawn alike. */
export function TrendChart({ buckets, metric }: { buckets: SeriesBucket[]; metric: string }) {
  if (buckets.length === 0) return null;
  const views = buckets.map((b) => ({ b, v: describeMetric(b.metric) }));
  const nums = views.flatMap(({ b }) => (typeof b.metric.value === "number" ? [b.metric.value] : []));
  const max = nums.length ? Math.max(...nums) : 0;
  const slot = W / views.length;
  const barW = Math.max(1, slot - Math.min(2, slot * 0.2));
  const unit = views.find(({ v }) => v.kind !== "unavailable")?.v.unit ?? "";
  return (
    <figure data-testid="onb-chart" data-metric={metric} data-max={max}>
      <svg viewBox={`0 0 ${W} ${H + 14}`} preserveAspectRatio="none" className="h-36 w-full" role="img" aria-label={`${metric} per bucket: ${nums.length} observed value(s), ${views.length - nums.length} bucket(s) without a value. Full values are in the table below.`}>
        <defs>
          <pattern id="onb-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="6" height="6" fill="var(--surface-hover)" /><line x1="0" y1="0" x2="0" y2="6" stroke="var(--faint)" strokeWidth="2" />
          </pattern>
        </defs>
        <line x1="0" y1={H} x2={W} y2={H} stroke="var(--control-border-hover)" strokeWidth="1" />
        {views.map(({ b, v }, i) => {
          const x = i * slot;
          const time = formatEt(b.bucketStartUtc);
          const common = { "data-testid": "onb-chart-bar", "data-start": b.bucketStartUtc, "data-kind": v.kind } as const;
          if (v.kind === "unavailable") {
            return <rect key={b.bucketStartUtc} {...common} className="onb-gap" x={x} y={0} width={barW} height={H}><title>{`${time} — no value (${v.reason})`}</title></rect>;
          }
          if (v.kind === "observed_zero") {
            return <rect key={b.bucketStartUtc} {...common} className="onb-bar-zero" x={x} y={H - 2} width={barW} height={2}><title>{`${time} — observed zero ${v.unit}`}</title></rect>;
          }
          const h = max > 0 ? Math.max(1, ((b.metric.value as number) / max) * H) : 0;
          return <rect key={b.bucketStartUtc} {...common} className="onb-bar" x={x} y={H - h} width={barW} height={h}><title>{`${time} — ${v.text} ${v.unit}`}</title></rect>;
        })}
        {views.map(({ b }, i) => {
          const bad = [...new Set(b.segments.map((s) => s.state))].filter((s) => s !== "observed");
          return bad.length ? <rect key={`c-${b.bucketStartUtc}`} data-testid="onb-chart-cover" data-state={bad.join(",")} x={i * slot} y={H + 3} width={barW} height={5} fill="var(--dash-warn)"><title>{bad.map((s) => segmentLabel(s as SegmentState)).join(", ")}</title></rect> : null;
        })}
      </svg>
      <figcaption className="mt-1 flex justify-between text-[11px] text-faint">
        <span>{formatEt(buckets[0].bucketStartUtc)}</span>
        <span>scale 0 – {max} {unit}</span>
        <span>{formatEt(buckets[buckets.length - 1].bucketEndUtc)}</span>
      </figcaption>
    </figure>
  );
}

/** Segmented band over the requested range: the width of each part is its real time span, one colour per coverage state. */
export function CoverageBand({ segments, fromUtc, toUtc }: { segments: CoverageSegment[]; fromUtc: string; toUtc: string }) {
  const total = Date.parse(toUtc) - Date.parse(fromUtc);
  if (segments.length === 0 || !(total > 0)) return null;
  return (
    <div className="flex h-3 w-full overflow-hidden rounded-sm border border-border" role="img" aria-label="Coverage over the selected range" data-testid="onb-coverage-band">
      {segments.map((s, i) => (
        <span key={i} className={`onb-seg-${s.state}`} data-state={s.state} style={{ width: `${((Date.parse(s.toUtc) - Date.parse(s.fromUtc)) / total) * 100}%` }} title={`${segmentLabel(s.state)}: ${formatEt(s.fromUtc)} → ${formatEt(s.toUtc)}`} />
      ))}
    </div>
  );
}
