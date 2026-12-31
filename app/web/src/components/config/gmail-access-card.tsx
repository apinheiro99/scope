"use client";

// Gmail access — the always-reachable place to authorize Google again, whatever the state of the last run.
import { useState } from "react";
import { RenewAccessButton } from "@/components/health/renew-access-button";
import { Card } from "@/components/scope-ui/card";
import { useScreenSnapshot } from "@/components/screen/screen-snapshot";
import { SettingsSection } from "@/components/ui/settings";
import { Badge } from "@/components/ui/badge";
import { GMAIL_ACCESS_VIEW, type SchedulersData } from "@/lib/dashboard-status";
import { humanizeTimestamp } from "@/lib/format-time";
import type { OAuthResultView } from "@/lib/gmail-oauth-result";
import { sectionResult } from "@/lib/screen-snapshot";
import type { ConfigScreenView } from "@/lib/screen-views";
import type { ObservabilityResult } from "@/lib/observability";

export function GmailAccessCard() {
  const { view, reload } = useScreenSnapshot<ConfigScreenView>();
  const [result, setResult] = useState<OAuthResultView | null>(null);
  const schedulers = view?.operational.status === "ok" ? (sectionResult(view.operational.data.schedulers) as ObservabilityResult<SchedulersData>) : null;
  const credential = schedulers?.state === "ok" ? schedulers.data.schedulers?.find((s) => s.name === "gmail-intake")?.credential : undefined;
  const access = GMAIL_ACCESS_VIEW[credential?.permission ?? "unknown"];

  return (
    <SettingsSection id="gmail-access" title="Gmail access" description="The Google permission SCOPE uses to read your job emails and file them in the Scope folder.">
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <dl className="space-y-2 text-sm">
            <div className="flex items-center gap-2"><dt className="w-40 text-muted">State</dt><dd><Badge tone={access.tone}>{access.state}</Badge></dd></div>
            <div className="flex gap-2"><dt className="w-40 text-muted">Permission</dt><dd>{access.permission}</dd></div>
            <div className="flex gap-2"><dt className="w-40 text-muted">Last authorization</dt><dd>{credential?.updatedAt ? humanizeTimestamp(credential.updatedAt) : "—"}</dd></div>
          </dl>
          <RenewAccessButton label="Authorize Gmail again" onFinished={(r) => { setResult(r); void reload(); }} />
        </div>
        {access.action && <p role="status" className="mt-3 text-sm font-medium text-dash-warn">{access.action}</p>}
        {result && <p role="status" data-testid="gmail-oauth-result" className="mt-3 text-sm"><strong>{result.title}.</strong> {result.body}</p>}
      </Card>
    </SettingsSection>
  );
}
