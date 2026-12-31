"use client";

// When onboarding raises an alert (Task #737). The backend evaluates and stores the alerts; this only edits the thresholds in /system/settings.
// Only the fields the user edited are sent, so the starvation default (2 x the summary interval) is not pinned by an unrelated edit.
import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/control";
import { SettingRow, SettingsList, SettingsSection } from "@/components/ui/settings";
import { Switch } from "@/components/ui/switch";
import { incomplete, toDraft, toPatch, type AlertPatch, type DirtyKey, type Draft } from "@/lib/alert-thresholds-draft";
import { fetchSystemSettings, saveOnboardingObservability } from "@/lib/maintenance";
import { useAutosave } from "@/lib/use-autosave";

export function AlertSettings() {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const dirty = useRef<Set<DirtyKey>>(new Set());
  const autosave = useAutosave<AlertPatch>("Alert thresholds", async (patch) => {
    const r = await saveOnboardingObservability({ alerts: patch });
    return r.state === "ok" ? { ok: true, value: patch } : { ok: false, reason: r.reason };
  });

  useEffect(() => {
    void fetchSystemSettings().then((r) => {
      if (r.state === "ok") setDraft(toDraft(r.data.onboardingObservability.alerts)); else setLoadError(r.reason);
    });
  }, []);

  function edit(key: DirtyKey, change: Partial<Draft>) {
    const next = { ...(draft as Draft), ...change };
    setDraft(next);
    dirty.current.add(key);
    const wait = incomplete(next, dirty.current);
    setWaiting(wait);
    if (wait) autosave.hold(); else autosave.edit(toPatch(next, dirty.current));
  }

  const number = (id: string, key: DirtyKey, field: keyof Draft, label: string) => (
    <Input id={`obs-alert-${id}`} data-testid={`obs-alert-${id}`} aria-label={label} type="number" inputMode="numeric" step={1} value={String((draft as Draft)[field])} onChange={(e) => edit(key, { [field]: e.target.value })} className="w-20 text-sm" />
  );
  const off = (id: string) => <span className="text-xs text-muted" data-testid={`obs-alert-${id}-off`}>Disabled</span>;

  return (
    <SettingsSection id="onboarding-alert-thresholds" data-testid="onboarding-alert-thresholds-card" title="Alerts" description="Changes apply from the next check on. A disabled alert is not checked, so its silence does not mean healthy.">
      {draft ? (
        <SettingsList>
          <SettingRow label="No execution worker" hint="Critical. Minutes with work waiting, a free slot and no worker on it.">
            {number("starvation", "starvation", "starvation", "No execution worker, minutes")}
          </SettingRow>
          <SettingRow label="Missing data" hint="Warning. Summaries in a row without data.">
            {number("gap", "gap", "gap", "Missing data, summaries")}
          </SettingRow>
          <SettingRow label="Long queue" hint="Warning. Items waiting.">
            {draft.queueOn ? number("queue", "queue", "queue", "Long queue, items") : off("queue")}
            <Switch checked={draft.queueOn} onChange={(queueOn) => edit("queue", { queueOn })} label="Long queue alert" data-testid="obs-alert-queue-on" />
          </SettingRow>
          <SettingRow label="Idle slots" hint="Warning. Slots in use stay below this share while there is work to do.">
            {draft.lowOn ? (
              <span className="flex items-center gap-2 text-xs text-muted">
                {number("low-pct", "low", "lowPct", "Idle slots, percent")} % for {number("low-min", "low", "lowMin", "Idle slots, minutes")} min
              </span>
            ) : off("low")}
            <Switch checked={draft.lowOn} onChange={(lowOn) => edit("low", { lowOn })} label="Idle slots alert" data-testid="obs-alert-low-on" />
          </SettingRow>
          <SettingRow label="Success rate" hint="Percent. Saved, but not evaluated yet.">
            {draft.succOn ? number("succ", "succ", "succ", "Success rate, percent") : off("succ")}
            <Switch checked={draft.succOn} onChange={(succOn) => edit("succ", { succOn })} label="Success rate alert" data-testid="obs-alert-succ-on" />
          </SettingRow>
        </SettingsList>
      ) : <p className="text-sm text-muted">{loadError ? `Alert thresholds unavailable: ${loadError}` : "Loading…"}</p>}
      {waiting && <p role="status" data-testid="obs-alert-waiting" className="mt-2 text-xs text-muted">Enter a value to enable this alert.</p>}
    </SettingsSection>
  );
}
