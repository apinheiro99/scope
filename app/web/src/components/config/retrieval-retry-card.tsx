"use client";

// How a refused or limited job page is tried again and when expired jobs go (ADR-0062). Read from and saved to /retrieval-retry/settings,
// the same rows the worker reads, so a change applies on its next cycle. The backend validates; its reason is shown as given.
import { useEffect, useState } from "react";
import { Input, Select } from "@/components/ui/control";
import { SettingRow, SettingsList, SettingsSection } from "@/components/ui/settings";
import { fetchRetrievalRetrySettings, saveRetrievalRetrySettings, type RetrievalRetrySettings } from "@/lib/maintenance";
import { useAutosave } from "@/lib/use-autosave";

type NumberKey = "maxIntervalMinutes" | "maxAttempts" | "horizonHours" | "batchSize" | "staleMaxAgeDays" | "expiredDeleteGraceDays";
type Form = Record<NumberKey | "backoffMinutes", string> & Pick<RetrievalRetrySettings, "mismatchAction">;

const toForm = (s: RetrievalRetrySettings): Form => ({
  backoffMinutes: s.backoffMinutes.join(", "),
  maxIntervalMinutes: String(s.maxIntervalMinutes),
  maxAttempts: String(s.maxAttempts),
  horizonHours: String(s.horizonHours),
  batchSize: String(s.batchSize),
  mismatchAction: s.mismatchAction,
  staleMaxAgeDays: String(s.staleMaxAgeDays),
  expiredDeleteGraceDays: String(s.expiredDeleteGraceDays),
});

const RETRY_FIELDS: { key: NumberKey; id: string; label: string; hint?: string }[] = [
  { key: "maxIntervalMinutes", id: "rr-max-interval", label: "Longest wait (minutes)" },
  { key: "maxAttempts", id: "rr-attempts", label: "Maximum attempts", hint: "After this many tries SCOPE stops trying. The job is kept." },
  { key: "horizonHours", id: "rr-horizon", label: "Stop trying after (hours)" },
  { key: "batchSize", id: "rr-batch", label: "Jobs per site in each round" },
];
const EXPIRY_FIELDS: typeof RETRY_FIELDS = [
  { key: "staleMaxAgeDays", id: "rr-stale-age", label: "Treat jobs as expired when older than (days)" },
  { key: "expiredDeleteGraceDays", id: "rr-delete-after", label: "Delete expired jobs after (days)", hint: "Counted from the day the job expired; a job its source says is gone is deleted at once. 0 deletes on the next pass. Jobs you applied to or noted are kept." },
];

export function RetrievalRetryCard() {
  const [form, setForm] = useState<Form | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const autosave = useAutosave<Form>("Retry settings", async (f) => {
    const r = await saveRetrievalRetrySettings({
      backoffMinutes: f.backoffMinutes.split(",").map((p) => Number(p.trim())),
      maxIntervalMinutes: Number(f.maxIntervalMinutes),
      maxAttempts: Number(f.maxAttempts),
      horizonHours: Number(f.horizonHours),
      batchSize: Number(f.batchSize),
      mismatchAction: f.mismatchAction,
      expiredDeleteGraceDays: Number(f.expiredDeleteGraceDays),
      staleMaxAgeDays: Number(f.staleMaxAgeDays),
    });
    return r.state === "ok" ? { ok: true, value: toForm(r.data.settings) } : { ok: false, reason: r.reason };
  }, setForm);

  useEffect(() => {
    void fetchRetrievalRetrySettings().then((r) => (r.state === "ok" ? setForm(toForm(r.data.settings)) : setLoadError(r.reason)));
  }, []);

  function edit(change: Partial<Form>) {
    const next = { ...(form as Form), ...change };
    setForm(next);
    // An empty box, or a list that ends in a comma, is still being typed: it is not zero.
    if (Object.values(next).some((v) => v.split(",").some((part) => part.trim() === ""))) autosave.hold(); else autosave.edit(next);
  }

  const numberRow = ({ key, id, label, hint }: (typeof RETRY_FIELDS)[number]) => (
    <SettingRow key={key} label={label} hint={hint} htmlFor={id}>
      <Input id={id} className="w-20 text-sm" inputMode="numeric" value={(form as Form)[key]} onChange={(e) => edit({ [key]: e.target.value })} />
    </SettingRow>
  );

  return (
    <SettingsSection id="retrieval-retry" title="Retries and expired jobs" description="How SCOPE tries again when a site refuses or limits a job page, and when expired jobs are deleted.">
      {form ? (
        <SettingsList>
          <SettingRow label="Wait between tries (minutes)" htmlFor="rr-backoff" hint="One value per try; the last one repeats. If the site says how long to wait, that is used, up to the longest wait.">
            <Input id="rr-backoff" className="w-40 text-sm" value={form.backoffMinutes} onChange={(e) => edit({ backoffMinutes: e.target.value })} />
          </SettingRow>
          {RETRY_FIELDS.map(numberRow)}
          <SettingRow label="Pages that show a different job" htmlFor="rr-mismatch" hint="Only when the page clearly belongs to another job. Kept ones stay out of the ranking.">
            <Select id="rr-mismatch" className="text-sm" value={form.mismatchAction} onChange={(e) => edit({ mismatchAction: e.target.value as Form["mismatchAction"] })}>
              <option value="keep">Keep</option>
              <option value="delete">Delete</option>
            </Select>
          </SettingRow>
          {EXPIRY_FIELDS.map(numberRow)}
        </SettingsList>
      ) : <p className="text-sm text-muted">{loadError ? `Settings unavailable: ${loadError}` : "Loading…"}</p>}
    </SettingsSection>
  );
}
