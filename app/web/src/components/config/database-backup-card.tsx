"use client";

// Database backup & restore — the last section of Config (Taiga SCOPE Story
// #287, Issues #281/#282). Everything shown is read from the maintenance API
// (src/maintenance/ on the server); this card keeps no state of its own about
// what the database is doing, so a reload or a reconnect shows the truth. A
// restore is never reported as done until the backend says it completed.

import { Button } from "@/components/ui/button";
import { Card } from "@/components/scope-ui";
import { useEffect, useRef, useState } from "react";
import { useScreenSnapshot } from "@/components/screen/screen-snapshot";
import type { ConfigScreenView } from "@/lib/screen-views";
import { Input } from "@/components/ui/control";
import { DialogShell } from "@/components/ui/dialog-shell";
import { SettingRow, SettingsList, SettingsSection } from "@/components/ui/settings";
import { Switch } from "@/components/ui/switch";
import { useAutosave } from "@/lib/use-autosave";
import { humanizeTimestamp } from "@/lib/format-time";
import {
  fetchBackupCatalog,
  fetchMaintenance,
  formatBytes,
  isActive,
  phaseLabel,
  progressText,
  recoverRestore,
  saveBackupSettings,
  startManualBackup,
  startRestore,
  verificationLabel,
  workerStateLabel,
  type BackupCatalogEntry,
  type MaintenanceStatus,
} from "@/lib/maintenance";

export function DatabaseBackupCard() {
  // Story #880: status and catalog are sections of the Config snapshot (backup state stays readable while the database is fenced).
  const { view, error, reload } = useScreenSnapshot<ConfigScreenView>();
  const status: MaintenanceStatus | null = view?.maintenance ?? null;
  const backups: BackupCatalogEntry[] | null = view?.catalog.backups ?? null;
  const loadError: string | null = view === null && error ? `Backup status unavailable: ${error}` : null;
  const load = reload;
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<BackupCatalogEntry | null>(null);

  const [autoEnabled, setAutoEnabled] = useState(true);
  const [dailyTime, setDailyTime] = useState("01:00");
  const [retentionDays, setRetentionDays] = useState("");
  const formDirty = useRef(false);
  const lastTerminal = useRef<string | null>(null);
  // An outcome is announced only for an operation this page saw running or started itself, never for an old one found on load.
  const seenActive = useRef<Set<string>>(new Set());
  const expectOutcome = useRef(false);

  const autosave = useAutosave("Backup settings", async (form: { autoEnabled: boolean; dailyTime: string; retentionDays: string }) => {
    const { autoEnabled, dailyTime, retentionDays } = form;
    const r = await saveBackupSettings({ autoEnabled, dailyTime, retentionDays: Number(retentionDays) });
    return r.state === "ok" ? { ok: true, value: form } : { ok: false, reason: r.reason };
  }, () => {
    formDirty.current = false;
    void load();
  });
  function edit(change: { autoEnabled?: boolean; dailyTime?: string; retentionDays?: string }) {
    const next = { autoEnabled, dailyTime, retentionDays, ...change };
    formDirty.current = true;
    setAutoEnabled(next.autoEnabled);
    setDailyTime(next.dailyTime);
    setRetentionDays(next.retentionDays);
    if (next.dailyTime && next.retentionDays) autosave.edit(next); else autosave.hold();
  }

  // The form follows the backend's schedule until the operator edits it.
  const schedule = status?.schedule ?? null;
  useEffect(() => {
    if (!schedule || formDirty.current) return;
    setAutoEnabled(schedule.autoEnabled);
    setDailyTime(schedule.dailyTime);
    setRetentionDays(String(schedule.retentionDays));
  }, [schedule]);

  const active = isActive(status?.operation);

  // Say what happened only once, and only from the backend's own terminal state.
  const op = status?.operation ?? null;
  useEffect(() => {
    if (!op) return;
    if (isActive(op)) {
      seenActive.current.add(op.id);
      return;
    }
    if (lastTerminal.current === op.id) return;
    lastTerminal.current = op.id;
    const announce = seenActive.current.has(op.id) || expectOutcome.current;
    if (announce) expectOutcome.current = false;
    if (announce && op.phase === "completed") {
      setNotice(
        op.kind === "restore"
          ? `Restore completed (confirmed by the backend). The database now holds the state of ${op.backupName}. A rescue backup of the previous state was kept${op.rescueBackup ? `: ${op.rescueBackup}` : ""}. Reload the page to refresh every other card.`
          : `Backup completed: ${op.backupName}.`,
      );
      setActionError(null);
    }
  }, [op]);

  async function backupNow() {
    setBusy(true);
    setNotice(null);
    setActionError(null);
    expectOutcome.current = true;
    const r = await startManualBackup();
    setBusy(false);
    if (r.state !== "ok") setActionError(`Could not start the backup: ${r.reason}`);
    await load();
  }

  async function confirmRestore() {
    if (!restoreTarget) return;
    setBusy(true);
    setNotice(null);
    setActionError(null);
    expectOutcome.current = true;
    const r = await startRestore(restoreTarget.name);
    setBusy(false);
    setRestoreTarget(null);
    if (r.state !== "ok") setActionError(`Restore was not started: ${r.reason}`);
    await load();
  }

  async function recover() {
    setBusy(true);
    setActionError(null);
    const r = await recoverRestore();
    setBusy(false);
    if (r.state !== "ok") setActionError(`Recovery failed: ${r.reason}`);
    else setNotice(`Recovery: ${r.data.details.join("; ")}.`);
    await load();
  }

  const sched = status?.schedule ?? null;
  const today = sched?.today ? `Today: ${sched.today.status}${sched.today.attempts > 1 ? ` (attempt ${sched.today.attempts})` : ""}${sched.today.error ? `, ${sched.today.error}` : ""}. ` : "";
  const repaired = sched?.repairedKeys.length ? ` Repaired settings: ${sched.repairedKeys.join(", ")}.` : "";
  const backupNote = status ? `${today}Stored in ${status.backupDir}.${repaired}` : undefined;

  return (
    <SettingsSection id="database-backup" title="Database backup & restore" description="Copies of the whole database, taken while jobs are paused. A restore replaces everything and loses what was saved after the chosen backup.">

      {loadError && (
        <Card variant="bad" role="alert" className="mb-3 px-3 py-2 text-xs text-dash-error">{loadError}</Card>
      )}
      {notice && <Card variant="good" className="mb-3 px-3 py-2 text-xs text-dash-ok">{notice}</Card>}
      {actionError && (
        <Card variant="bad" role="alert" className="mb-3 px-3 py-2 text-xs text-dash-error">{actionError}</Card>
      )}

      {status?.fence.stale && status.fence.active && (
        <Card variant="warn" role="alert" className="mb-3 px-3 py-2 text-xs text-dash-warn">
          A restore was interrupted and the system is still paused. Recovery puts the previous database back (or finishes cleaning up a completed restore) and resumes jobs.
          <Button onClick={recover} disabled={busy} variant="outline" className="ml-2">Recover now</Button>
        </Card>
      )}

      {/* Progress of the current or last operation */}
      {op && (
        <Card className="mb-3 px-4 py-3" role="status" aria-live="polite">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="font-medium text-dash-fg">{op.kind === "restore" ? "Restore" : "Backup"}</span>
            <span className={phaseClass(op.phase)}>{phaseLabel(op)}</span>
            {progressText(op.progress) && <span className="text-xs text-dash-muted">{progressText(op.progress)}</span>}
            <span className="text-xs text-dash-muted">started {humanizeTimestamp(op.startedAt)}{op.finishedAt ? ` · finished ${humanizeTimestamp(op.finishedAt)}` : ""}</span>
          </div>
          {op.workers.length > 0 && (
            <ul className="mt-2 grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
              {op.workers.map((w) => (
                <li key={w.job} className="flex justify-between gap-3 border-b border-dash-border/50 py-1">
                  <span className="text-dash-fg">{w.label}</span>
                  <span className="text-dash-muted">{workerStateLabel(w)}</span>
                </li>
              ))}
            </ul>
          )}
          {op.error && <p className="mt-2 text-xs text-dash-error">Failed: {op.error}</p>}
          {op.warnings.map((w) => (
            <p key={w} className="mt-1 text-xs text-dash-warn">{w}</p>
          ))}
          {op.pruned.length > 0 && <p className="mt-1 text-xs text-dash-muted">Removed by retention: {op.pruned.join(", ")}</p>}
        </Card>
      )}

      {/* Schedule + retention */}
      <SettingsList>
        <SettingRow label="Automatic daily backup" hint={sched ? (sched.autoEnabled ? `Next one: ${humanizeTimestamp(sched.nextRunAt)}` : "Off") : undefined}>
          <Switch checked={autoEnabled} onChange={(next) => edit({ autoEnabled: next })} label="Automatic daily backup" />
        </SettingRow>
        <SettingRow label="Time" hint="Server clock" htmlFor="backup-time">
          <Input id="backup-time" type="time" value={dailyTime} onChange={(e) => edit({ dailyTime: e.target.value })} className="text-sm" />
        </SettingRow>
        <SettingRow label="Keep (days)" htmlFor="backup-keep" hint="Older backups are removed after each new one is checked. Protected backups stay.">
          <Input id="backup-keep" type="number" min={1} max={365} value={retentionDays} onChange={(e) => edit({ retentionDays: e.target.value })} className="w-20 text-sm" />
        </SettingRow>
        <SettingRow label="Back up now" hint={backupNote}>
          <Button onClick={backupNow} disabled={busy || active} variant="outline" size="sm">Back up now</Button>
        </SettingRow>
      </SettingsList>

      {/* Catalog */}
      <div className="h-3" aria-hidden />
      <Card as="details" className="p-0" data-testid="backup-catalog">
        <summary className="cursor-pointer border-b border-dash-border px-4 py-2 text-[11px] font-semibold uppercase tracking-wide text-dash-muted">Backups{backups ? ` (${backups.length})` : ""}</summary>
        {backups === null ? (
          <p className="px-4 py-3 text-xs text-dash-muted">Loading…</p>
        ) : backups.length === 0 ? (
          <p className="px-4 py-3 text-xs text-dash-muted">No backups yet.</p>
        ) : (
          <ul>
            {backups.map((b) => (
              <li key={b.name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-dash-border px-4 py-2.5 text-sm last:border-b-0">
                <div className="min-w-0">
                  <div className="truncate font-mono text-xs text-dash-fg">{b.name}</div>
                  <div className="text-[11px] text-dash-muted">
                    {b.manifest ? `${humanizeTimestamp(b.manifest.createdAtUtc)} · ${b.manifest.origin}${b.manifest.protected ? " · protected" : ""} · ${formatBytes(b.manifest.sizeBytes)} · ${b.manifest.tableCount} tables` : "no details"}
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className={b.valid ? "text-xs text-dash-ok" : "text-xs text-dash-error"}>{verificationLabel(b)}</span>
                  <Button
                    onClick={() => setRestoreTarget(b)}
                    disabled={!b.valid || busy || active}
                    aria-label={`Restore ${b.name}`}
                    variant="danger-outline" size="sm"
                  >
                    Restore…
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {restoreTarget && (
        <RestoreDialog entry={restoreTarget} busy={busy} onCancel={() => setRestoreTarget(null)} onConfirm={confirmRestore} />
      )}
    </SettingsSection>
  );
}

function RestoreDialog({ entry, busy, onCancel, onConfirm }: { entry: BackupCatalogEntry; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  const [typed, setTyped] = useState("");
  const [ack, setAck] = useState(false);
  const ready = ack && typed === entry.name;
  return (
    <DialogShell title="Restore the whole database?" onClose={onCancel} maxWidthClassName="max-w-lg">
      <div className="space-y-3 text-sm text-dash-fg">
        <p>
          You are about to replace <strong>the entire SCOPE database</strong> with the backup{" "}
          <span className="font-mono text-xs">{entry.name}</span>
          {entry.manifest ? <> taken {humanizeTimestamp(entry.manifest.createdAtUtc)}</> : null}.
        </p>
        <ul className="list-disc space-y-1 pl-5 text-xs text-dash-muted">
          <li><strong className="text-dash-error">Everything saved after that backup is lost</strong> — postings, tracker changes, settings, run history.</li>
          <li>Scheduled jobs are paused first; a job that does not finish within a minute is ended.</li>
          <li>A protected rescue backup of the current database is made first, so this can be undone by restoring it.</li>
          <li>Jobs that are enabled now stay enabled, and disabled ones stay disabled.</li>
        </ul>
        <label className="flex items-start gap-2 text-xs">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5" />
          I understand that every change made after this backup will be lost.
        </label>
        <label className="block text-xs text-dash-muted">
          Type the backup name to confirm
          <Input
            type="text"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={entry.name}
            autoComplete="off"
            className="mt-1 w-full font-mono"
          />
        </label>
      </div>
      <div className="mt-6 flex justify-end gap-2">
        <Button onClick={onCancel} variant="outline">Cancel</Button>
        <Button
          onClick={onConfirm}
          disabled={!ready || busy}
          variant="danger"
        >
          Restore database
        </Button>
      </div>
    </DialogShell>
  );
}

function phaseClass(phase: string): string {
  if (phase === "completed") return "text-xs font-medium text-dash-ok";
  if (phase === "failed") return "text-xs font-medium text-dash-error";
  return "text-xs font-medium text-dash-primary";
}
