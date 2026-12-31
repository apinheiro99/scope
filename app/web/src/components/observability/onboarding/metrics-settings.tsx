"use client";

// How often onboarding metrics are summarized and how long each level is kept (GET/PATCH /system/settings, onboardingObservability).
// The server validates the whole block; its reason is shown as given.
import { useEffect, useState } from "react";
import { Input } from "@/components/ui/control";
import { SettingRow, SettingsList, SettingsSection } from "@/components/ui/settings";
import { fetchSystemSettings, saveOnboardingObservability, type OnboardingObservabilitySettings } from "@/lib/maintenance";
import { useAutosave } from "@/lib/use-autosave";

type Block = Pick<OnboardingObservabilitySettings, "aggregationIntervalMinutes" | "retention">;
type Draft = { interval: string; detailed: string; hourly: string; lane: string };
const toDraft = (b: Block): Draft => ({
  interval: String(b.aggregationIntervalMinutes), detailed: String(b.retention.detailedDays),
  hourly: String(b.retention.hourlyDays), lane: String(b.retention.laneProviderDays),
});
const toBlock = (d: Draft): Block => ({
  aggregationIntervalMinutes: Number(d.interval),
  retention: { detailedDays: Number(d.detailed), hourlyDays: Number(d.hourly), laneProviderDays: Number(d.lane) },
});

const FIELDS: { key: keyof Draft; label: string; hint: string }[] = [
  { key: "interval", label: "Summarize every", hint: "Minutes, 1 to 60" },
  { key: "detailed", label: "Keep every interval for", hint: "Days" },
  { key: "hourly", label: "Keep hourly totals for", hint: "Days" },
  { key: "lane", label: "Keep lane and provider totals for", hint: "Days" },
];

export function MetricsSettings() {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const autosave = useAutosave<Block>("Metrics settings", async (block) => {
    const r = await saveOnboardingObservability(block);
    return r.state === "ok" ? { ok: true, value: r.data.onboardingObservability } : { ok: false, reason: r.reason };
  }, (stored) => setDraft(toDraft(stored)));

  useEffect(() => {
    void fetchSystemSettings().then((r) => {
      if (r.state === "ok") setDraft(toDraft(r.data.onboardingObservability)); else setLoadError(r.reason);
    });
  }, []);

  function edit(key: keyof Draft, value: string) {
    const next = { ...(draft as Draft), [key]: value };
    setDraft(next);
    if (Object.values(next).some((v) => v.trim() === "")) autosave.hold(); else autosave.edit(toBlock(next));
  }

  return (
    <SettingsSection id="onboarding-observability" data-testid="onboarding-observability-card" title="Metrics" description="Changes apply from the next summary on. History already saved is not rewritten.">
      {draft ? (
        <SettingsList>
          {FIELDS.map((f) => (
            <SettingRow key={f.key} label={f.label} hint={f.hint} htmlFor={`obs-${f.key}`}>
              <Input id={`obs-${f.key}`} data-testid={`obs-${f.key}`} type="number" inputMode="numeric" step={1} value={draft[f.key]} onChange={(e) => edit(f.key, e.target.value)} className="w-20 text-sm" />
            </SettingRow>
          ))}
        </SettingsList>
      ) : <p className="text-sm text-muted">{loadError ? `Metrics settings unavailable: ${loadError}` : "Loading…"}</p>}
    </SettingsSection>
  );
}
