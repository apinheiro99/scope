"use client";

// Log policy, owned by GET/PATCH /system/settings. Database-backup retention is a different setting, in its own section.
import { useEffect, useState } from "react";
import { Input } from "@/components/ui/control";
import { SettingRow, SettingsList, SettingsSection } from "@/components/ui/settings";
import { fetchSystemSettings, saveLogRetentionDays, type SystemSettings } from "@/lib/maintenance";
import { useAutosave } from "@/lib/use-autosave";

const MAX_DAYS = 365;

export function SystemSettingsCard() {
  const [settings, setSettings] = useState<SystemSettings | null>(null);
  const [retentionDays, setRetentionDays] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const autosave = useAutosave<number>("Log settings", async (days) => {
    const r = await saveLogRetentionDays(days);
    return r.state === "ok" ? { ok: true, value: r.data.logging.retentionDays } : { ok: false, reason: r.reason };
  }, (stored) => setRetentionDays(String(stored)));

  useEffect(() => {
    void fetchSystemSettings().then((r) => {
      if (r.state !== "ok") { setLoadError(r.reason); return; }
      setSettings(r.data);
      setRetentionDays(String(r.data.logging.retentionDays));
    });
  }, []);

  function edit(raw: string) {
    setRetentionDays(raw);
    const days = Number(raw);
    if (Number.isInteger(days) && days >= 1 && days <= MAX_DAYS) autosave.edit(days); else autosave.hold();
  }

  return (
    <SettingsSection id="logging-settings" title="Logs" description="A new file is started every day. Old files are deleted after the days below.">
      {settings ? (
        <SettingsList>
          <SettingRow label="Log retention (days)" hint={`1 to ${MAX_DAYS}`} htmlFor="log-retention-days">
            <Input id="log-retention-days" data-testid="log-retention-days" type="number" min={1} max={MAX_DAYS} value={retentionDays} onChange={(e) => edit(e.target.value)} className="w-20 text-sm" />
          </SettingRow>
          <SettingRow label="Level">{settings.logging.level}</SettingRow>
          <SettingRow label="Hide private data">{settings.logging.redactionEnabled ? "On" : "Off"}</SettingRow>
        </SettingsList>
      ) : <p className="text-sm text-muted">{loadError ? `Log settings unavailable: ${loadError}` : "Loading…"}</p>}
    </SettingsSection>
  );
}
