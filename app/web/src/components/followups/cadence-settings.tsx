"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/control";
import { SettingRow, SettingsList, SettingsSection } from "@/components/ui/settings";
import type { SaveResult } from "@/lib/autosave";
import { PROFILE_CADENCE_KEYS, type ProfileCadenceKey } from "@/lib/followups";
import { useAutosave } from "@/lib/use-autosave";

// Kept in config/profile.yml (followup_cadence), where the CLI reads the same values.

const FIELDS: { key: ProfileCadenceKey; label: string; hint: string }[] = [
  { key: "applied_first_days", label: "First follow-up", hint: "Days after applying" },
  { key: "applied_subsequent_days", label: "Between follow-ups", hint: "Days, while there is no reply" },
  { key: "applied_max_followups", label: "Follow-ups before giving up", hint: "After these the application counts as cold" },
  { key: "responded_initial_days", label: "Answer a reply within", hint: "Days" },
  { key: "responded_subsequent_days", label: "Between touches after a reply", hint: "Days" },
  { key: "interview_thankyou_days", label: "Thank-you note within", hint: "Days after the interview stage starts" },
];

type Draft = Record<ProfileCadenceKey, string>;
type Cadence = Record<ProfileCadenceKey, number>;

/** null while any field is not a whole number: "3.5" and "7abc" are refused, not cut. */
function toCadence(draft: Draft): Cadence | null {
  const entries = PROFILE_CADENCE_KEYS.map((key) => [key, draft[key].trim() === "" ? Number.NaN : Number(draft[key])] as const);
  return entries.every(([, days]) => Number.isInteger(days) && days >= 0) ? (Object.fromEntries(entries) as Cadence) : null;
}

async function saveCadence(cadence: Cadence): Promise<SaveResult<Cadence>> {
  const res = await fetch("/api/followups/cadence", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cadence) });
  if (res.ok) return { ok: true, value: cadence };
  const body = await res.json().catch(() => ({}));
  return { ok: false, reason: typeof body.error === "string" ? body.error : "Could not save." };
}

export function CadenceSettings({ onSaved }: { onSaved: () => void }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loadError, setLoadError] = useState(false);
  const autosave = useAutosave("Follow-up timing", saveCadence, onSaved);

  // A failed load never shows defaults: the next edit would save them over the real values.
  const load = useCallback(() => {
    setLoadError(false);
    fetch("/api/followups/cadence")
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then((d: { effective?: Partial<Cadence> }) => setDraft(Object.fromEntries(PROFILE_CADENCE_KEYS.map((key) => [key, String(d.effective?.[key] ?? "")])) as Draft))
      .catch(() => setLoadError(true));
  }, []);
  useEffect(load, [load]);

  function change(key: ProfileCadenceKey, value: string) {
    if (!draft) return;
    const next = { ...draft, [key]: value };
    setDraft(next);
    const cadence = toCadence(next);
    if (cadence) autosave.edit(cadence);
    else autosave.hold();
  }

  return (
    <SettingsSection id="followup-cadence" title="When to follow up" description="These decide which applications this list marks as due.">
      {loadError && (
        <div role="alert" className="text-sm text-dash-error">
          The current values could not be read.
          <Button onClick={load} variant="outline" size="sm" className="ml-3">Retry</Button>
        </div>
      )}
      {draft && !loadError && (
        <SettingsList>
          {FIELDS.map((f) => (
            <SettingRow key={f.key} label={f.label} hint={f.hint} htmlFor={f.key}>
              <Input id={f.key} type="number" min={0} step={1} className="w-20" value={draft[f.key]} onChange={(e) => change(f.key, e.target.value)} />
            </SettingRow>
          ))}
        </SettingsList>
      )}
    </SettingsSection>
  );
}
