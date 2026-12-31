"use client";

// How many onboarding workers of each class may run at once (ADR-0093). The backend owns the limits and their range.
import { useEffect, useState } from "react";
import { Input } from "@/components/ui/control";
import { SettingRow, SettingsList, SettingsSection } from "@/components/ui/settings";
import { fetchOnboardingWorkerMaxima, saveOnboardingWorkerMaxima, type OnboardingWorkerClass, type OnboardingWorkerMaximaSettings } from "@/lib/maintenance";
import { useAutosave } from "@/lib/use-autosave";

type Maxima = Record<OnboardingWorkerClass, number>;
const CLASSES: { key: OnboardingWorkerClass; label: string }[] = [
  { key: "execution", label: "Execution" },
  { key: "discovery", label: "Discovery" },
  { key: "heavy", label: "Heavy discovery" },
  { key: "retry", label: "Delayed retry" },
];

export function WorkerLimits() {
  const [view, setView] = useState<OnboardingWorkerMaximaSettings | null>(null);
  const [draft, setDraft] = useState<Record<OnboardingWorkerClass, string> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const show = (m: Maxima) => setDraft({ execution: String(m.execution), discovery: String(m.discovery), heavy: String(m.heavy), retry: String(m.retry) });
  const autosave = useAutosave<Maxima>("Worker limits", async (value) => {
    const r = await saveOnboardingWorkerMaxima(value);
    return r.state === "ok" ? { ok: true, value: r.data.maxima } : { ok: false, reason: r.reason };
  }, show);

  useEffect(() => {
    void fetchOnboardingWorkerMaxima().then((r) => {
      if (r.state === "ok") { setView(r.data); show(r.data.maxima); } else setLoadError(r.reason);
    });
  }, []);

  const edit = (key: OnboardingWorkerClass, raw: string) => {
    if (!draft || !view) return;
    const next = { ...draft, [key]: raw };
    setDraft(next);
    const complete = Object.values(next).every((v) => v.trim() !== "" && Number.isInteger(Number(v)) && Number(v) >= view.min && Number(v) <= view.max);
    if (complete) autosave.edit({ execution: Number(next.execution), discovery: Number(next.discovery), heavy: Number(next.heavy), retry: Number(next.retry) });
    else autosave.hold();
  };

  return (
    <SettingsSection id="onboarding_worker_limits" data-testid="worker-maxima-card" title="Worker limits"
      description="The most workers of each kind that may run at the same time. A kind with nothing to do uses none.">
      {view && draft ? (
        <SettingsList>
          {CLASSES.map(({ key, label }) => (
            <SettingRow key={key} label={label} htmlFor={`worker-max-${key}`} hint={`${view.min} to ${view.max}`}>
              <Input id={`worker-max-${key}`} data-testid={`worker-max-${key}`} type="number" inputMode="numeric" min={view.min} max={view.max} step={1} value={draft[key]} onChange={(e) => edit(key, e.target.value)} className="w-20 text-sm" />
            </SettingRow>
          ))}
        </SettingsList>
      ) : <p className="text-sm text-muted">{loadError ? `Worker limits unavailable: ${loadError}` : "Loading…"}</p>}
    </SettingsSection>
  );
}
