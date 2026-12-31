"use client";

import { useState } from "react";
import { DialogShell } from "@/components/ui/dialog-shell";
import { Input } from "@/components/ui/control";
import { Segmented } from "@/components/ui/segmented";
import { SettingRow, SettingsList } from "@/components/ui/settings";
import type { SaveResult } from "@/lib/autosave";
import type { SchedulerEntry } from "@/lib/dashboard-status";
import { humanizeTimestamp } from "@/lib/format-time";
import { schedulerLabel } from "@/lib/monitored-systems";
import { patchScheduler } from "@/lib/observability";
import { inferMode, previewRuns } from "@/lib/schedule-model";
import { useAutosave } from "@/lib/use-autosave";

type Schedule = { mode: "daily" | "interval"; dailyTime: string; windowStart: string; windowEnd: string; cadenceMinutes: string };

const MODES = [{ value: "daily", label: "Once a day" }, { value: "interval", label: "Every few minutes" }] as const;
const MAX_CADENCE_MINUTES = 1439;

/** When one worker runs. Each change saves itself; the switch that turns the worker on or off is in its row. */
export function ScheduleSettings({ entry, onClose, onSaved }: { entry: SchedulerEntry; onClose: () => void; onSaved: () => void }) {
  const { configured, name } = entry;
  const [form, setForm] = useState<Schedule>({
    mode: inferMode(configured) === "interval" ? "interval" : "daily",
    dailyTime: configured.dailyTime || "09:00",
    windowStart: configured.activeWindowStart || "00:00",
    windowEnd: configured.activeWindowEnd || "23:59",
    cadenceMinutes: String(configured.pollIntervalMinutes || 60),
  });
  const autosave = useAutosave<Schedule>(`${schedulerLabel(name)} schedule`, async (next): Promise<SaveResult<Schedule>> => {
    // `enabled` is left out on purpose: the row's switch is its only writer.
    const result = await patchScheduler(name, next.mode === "daily"
      ? { mode: "daily", dailyTime: next.dailyTime }
      : { mode: "interval", windowStart: next.windowStart, windowEnd: next.windowEnd, cadenceMinutes: Number(next.cadenceMinutes) });
    return result.state === "ok" ? { ok: true, value: next } : { ok: false, reason: result.reason };
  }, onSaved);

  const runs = (s: Schedule) => (s.mode === "daily" ? previewRuns("daily", s.dailyTime, undefined, undefined) : previewRuns("interval", undefined, s.windowStart, Number(s.cadenceMinutes)));
  function change(patch: Partial<Schedule>) {
    const next = { ...form, ...patch };
    setForm(next);
    const cadence = Number(next.cadenceMinutes);
    const complete = next.mode === "daily" ? next.dailyTime !== "" : next.windowStart !== "" && next.windowEnd !== "" && Number.isInteger(cadence) && cadence >= 1 && cadence <= MAX_CADENCE_MINUTES;
    if (complete) autosave.edit(next);
    else autosave.hold();
  }
  const preview = runs(form);

  return (
    <DialogShell title={`${schedulerLabel(name)}: schedule`} onClose={onClose}>
      <SettingsList>
        <SettingRow label="Runs">
          <Segmented aria-label="How often it runs" options={MODES} value={form.mode} onChange={(mode) => change({ mode })} />
        </SettingRow>
        {form.mode === "daily" ? (
          <SettingRow label="Time" htmlFor="schedule-time">
            <Input id="schedule-time" type="time" value={form.dailyTime} onChange={(e) => change({ dailyTime: e.target.value })} />
          </SettingRow>
        ) : (
          <>
            <SettingRow label="From" htmlFor="schedule-from">
              <Input id="schedule-from" type="time" value={form.windowStart} onChange={(e) => change({ windowStart: e.target.value })} />
            </SettingRow>
            <SettingRow label="Until" htmlFor="schedule-until">
              <Input id="schedule-until" type="time" value={form.windowEnd} onChange={(e) => change({ windowEnd: e.target.value })} />
            </SettingRow>
            <SettingRow label="Minutes between runs" htmlFor="schedule-cadence">
              <Input id="schedule-cadence" type="number" min={1} max={MAX_CADENCE_MINUTES} className="w-20" value={form.cadenceMinutes} onChange={(e) => change({ cadenceMinutes: e.target.value })} />
            </SettingRow>
          </>
        )}
      </SettingsList>
      <h3 className="mt-6 text-sm font-medium text-foreground">Next runs</h3>
      {preview.length > 0
        ? <ul className="mt-1 space-y-0.5 text-xs text-muted">{preview.map((run) => <li key={run.toISOString()}>{humanizeTimestamp(run.toISOString())}</li>)}</ul>
        : <p className="mt-1 text-xs text-muted">Fill in the times above to see them.</p>}
    </DialogShell>
  );
}
