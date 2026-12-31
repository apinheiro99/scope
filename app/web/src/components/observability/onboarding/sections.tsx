"use client";
import { useRef } from "react";
import "./onboarding.css";

export const SECTIONS = [
  { id: "overview", label: "Overview" },
  { id: "capacity", label: "Capacity" },
  { id: "demand", label: "Demand" },
  { id: "workers", label: "Workers" },
  { id: "discovery", label: "Discovery" },
  { id: "queue-health", label: "Queue Health" },
  { id: "dispositions", label: "Dispositions" },
] as const;
export type SectionId = (typeof SECTIONS)[number]["id"];

/** Storyboard content with no canonical source in the four read models (summary, series, lanes, alerts), per section. */
export const NOT_MEASURED: Record<SectionId, { title: string; items: readonly string[] }> = {
  overview: { title: "Pacing and maintenance", items: ["Recovery estimate", "Next maintenance occurrence", "Operational heartbeat metrics"] },
  capacity: { title: "Worker capacity mix", items: ["Active workers", "Free slots / free capacity", "Capacity over time by worker type"] },
  demand: { title: "Demand versus workers", items: ["Eligible Execution demand", "Demand versus active workers", "Queue age, eligible-since, stage age, claim age"] },
  workers: { title: "Worker detail", items: ["Worker headcount over time", "Idle reasons", "Per-worker reservations"] },
  discovery: { title: "Discovery detail", items: ["Active Discovery lane count over time", "Waiting reasons", "Throughput targets"] },
  "queue-health": { title: "Queue health", items: ["Queue health percentage", "Queue depth over time", "Service-level targets"] },
  dispositions: { title: "Outcome classes", items: ["Storyboard outcome classes beyond the recorded dispositions", "Outcome percentages without a defined denominator"] },
};

/** KPI tiles shown per section (ids match the summary totals); an empty list means the section shows none. */
export const SECTION_KPIS: Record<SectionId, readonly string[]> = {
  overview: ["dequeued-execution", "dequeued-discovery", "dequeued-maintenance", "busy-execution", "busy-discovery", "busy-maintenance", "slot-utilization", "error-rate", "postings-executed", "paced-yields", "errors", "retrieval-attempts", "retrieval-verified"],
  capacity: ["slot-utilization", "busy-execution", "busy-discovery", "busy-maintenance"],
  demand: ["dequeued-execution", "dequeued-discovery", "dequeued-maintenance", "postings-executed"],
  workers: ["busy-execution", "busy-discovery", "busy-maintenance", "slot-utilization", "paced-yields"],
  discovery: ["dequeued-discovery", "busy-discovery", "retrieval-attempts", "retrieval-verified"],
  "queue-health": [],
  dispositions: [],
};
/** Series preset when a section opens (ignored while a lane is focused: lane series have their own metric vocabulary). */
export const SECTION_SERIES: Record<SectionId, { metric: string; group: string }> = {
  overview: { metric: "dequeued", group: "" },
  capacity: { metric: "busy_seconds", group: "" },
  demand: { metric: "dequeued", group: "" },
  workers: { metric: "busy_seconds", group: "" },
  discovery: { metric: "dequeued", group: "discovery" },
  "queue-health": { metric: "dequeued", group: "" },
  dispositions: { metric: "dequeued", group: "" },
};
export const SECTION_SURFACES: Record<SectionId, readonly ("summary" | "series" | "lanes" | "alerts" | "events")[]> = {
  overview: ["summary", "alerts", "series", "lanes"],
  capacity: ["summary", "series"],
  demand: ["summary", "series"],
  workers: ["summary", "events", "series", "lanes"],
  discovery: ["summary", "events", "lanes", "series"],
  "queue-health": ["summary", "events", "alerts"],
  dispositions: ["summary"],
};

/** WAI-ARIA tabs: roving tabindex, Left/Right/Home/End move and select. */
export function OnboardingTabs({ value, onChange }: { value: SectionId; onChange: (s: SectionId) => void }) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (to: number) => {
    const i = (to + SECTIONS.length) % SECTIONS.length;
    onChange(SECTIONS[i].id);
    refs.current[i]?.focus();
  };
  return (
    <div role="tablist" aria-label="Onboarding sections" className="flex flex-wrap gap-1 border-b border-border" data-testid="onb-tabs">
      {SECTIONS.map((s, i) => (
        <button
          key={s.id}
          ref={(el) => { refs.current[i] = el; }}
          role="tab"
          type="button"
          id={`onb-tab-${s.id}`}
          aria-selected={value === s.id}
          aria-controls="onb-tabpanel"
          tabIndex={value === s.id ? 0 : -1}
          className="onb-tab"
          data-testid={`onb-tab-${s.id}`}
          onClick={() => onChange(s.id)}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") { e.preventDefault(); move(i + 1); }
            else if (e.key === "ArrowLeft") { e.preventDefault(); move(i - 1); }
            else if (e.key === "Home") { e.preventDefault(); move(0); }
            else if (e.key === "End") { e.preventDefault(); move(SECTIONS.length - 1); }
          }}
        >
          {s.label}
        </button>
      ))}
    </div>
  );
}
