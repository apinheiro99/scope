"use client";

import { useEffect, useState } from "react";
import { Check, CircleDashed, ExternalLink, Loader2 } from "lucide-react";
import { Card, Scope, PageHeader } from "@/components/scope-ui";
import { ChatGptTunnelCard } from "@/components/config/chatgpt-tunnel-card";
import { DatabaseBackupCard } from "@/components/config/database-backup-card";
import { GmailAccessCard } from "@/components/config/gmail-access-card";
import { SystemSettingsCard } from "@/components/config/system-settings-card";
import { ScreenSnapshotProvider } from "@/components/screen/screen-snapshot";
import { SettingsSection } from "@/components/ui/settings";
import { cn } from "@/lib/cn";
import { chooseAiTool, resolveCliId } from "@/lib/saved-cli";
import { TUNNEL_AGENT } from "@/lib/ai-queue";
import { showToast } from "@/lib/toast";

type Cli = {
  id: string;
  name: string;
  run: string;
  url: string;
  installed: boolean;
  path: string | null;
};

export function ConfigForm() {
  return (
    <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <PageHeader title="Config" subtitle="General settings. Each change saves itself. Settings of one screen are on that screen, under Settings." />
      <ScreenSnapshotProvider screen="config">
        <div className="mt-8 grid items-start gap-x-10 gap-y-10 xl:grid-cols-2">
          <div className="space-y-10">
            <AiToolSection />
            <GmailAccessCard />
            <DatabaseBackupCard />
          </div>
          <div className="space-y-10">
            <SystemSettingsCard />
          </div>
        </div>
      </ScreenSnapshotProvider>
    </Scope>
  );
}

/** The AI tool that takes the work in the queue (lib/saved-cli.ts). */
function AiToolSection() {
  const [clis, setClis] = useState<Cli[] | null>(null);
  const [cliId, setCliId] = useState<string | null>(null);

  useEffect(() => {
    void resolveCliId().then(setCliId);
    fetch("/api/clis")
      .then((r) => r.json())
      .then((d) => setClis(d.clis ?? []))
      .catch(() => setClis([]));
  }, []);

  function choose(id: string, name: string) {
    chooseAiTool(id)
      .then(() => {
        setCliId(id);
        showToast(`AI tool saved: ${name}`);
      })
      .catch((e: Error) => showToast(`AI tool not saved: ${e.message}`));
  }

  return (
    <SettingsSection id="ai-tool" title="AI tool" description="SCOPE runs on an AI tool you already have, signed in with your own account. Supported agent CLIs: Claude Code, Codex and GitHub Copilot CLI.">
      {clis === null ? (
        <p className="flex items-center gap-2 text-sm text-muted"><Loader2 className="size-4 animate-spin" /> Checking what&apos;s on your computer…</p>
      ) : (
        <div className="space-y-2">
          <ChatGptTunnelCard selected={cliId === TUNNEL_AGENT} onChoose={() => choose(TUNNEL_AGENT, "ChatGPT tunnel")} />
          {clis.map((c) => (
            <Card key={c.id} variant={c.id === cliId ? "accent" : "default"} className={cn("flex items-center gap-3 px-4 py-3 text-sm", !c.installed && "opacity-60")}>
              {c.installed ? <Check className="size-4 shrink-0 text-dash-ok" /> : <CircleDashed className="size-4 shrink-0 text-faint" />}
              <button type="button" disabled={!c.installed} aria-pressed={c.id === cliId} onClick={() => choose(c.id, c.name)} className="flex flex-1 items-center gap-2 text-left max-sm:min-h-[44px]">
                <span className="font-medium text-foreground">{c.name}</span>
                <span className="font-mono text-xs text-faint">{c.run}</span>
              </button>
              {c.installed ? (
                <span className="text-xs text-muted">{c.id === cliId ? "In use" : "Installed"}</span>
              ) : (
                <a href={c.url} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center justify-center gap-1 text-xs text-brand-text hover:underline max-sm:min-h-[44px]">
                  Install <ExternalLink className="size-3" />
                </a>
              )}
            </Card>
          ))}
          {!clis.some((c) => c.installed) && (
            <Card variant="dashed" className="p-4 text-sm text-muted">
              No supported tool was found on this computer.
            </Card>
          )}
          <p className="text-xs text-faint">Best on Claude Code: live progress, applying and AI search. The other tools do the main tasks.</p>
        </div>
      )}
    </SettingsSection>
  );
}
