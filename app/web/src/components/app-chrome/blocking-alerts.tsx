"use client";

// The ONE alert for everything that leaves SCOPE not working (PO 2026-12-27): a flashing banner on every page.
import { useEffect, useState } from "react";
import Link from "next/link";
import { RenewAccessButton } from "@/components/health/renew-access-button";
import { ScreenSnapshotProvider, useScreenSnapshot } from "@/components/screen/screen-snapshot";
import { apiAlert, aiToolAlert, type BlockingAlert } from "@/lib/blocking-alerts";
import { fetchObservability } from "@/lib/observability";
import { TUNNEL_AGENT } from "@/lib/ai-queue";
import { buttonVariants } from "@/components/ui/button";
import type { ShellView } from "@/lib/screen-views";

const readJson = <T,>(url: string) => fetch(url, { cache: "no-store" }).then((r) => (r.ok ? (r.json() as Promise<T>) : null)).catch(() => null);

async function readAiToolAlert(agent: string): Promise<BlockingAlert | null> {
  if (agent === TUNNEL_AGENT) return aiToolAlert(agent, (await readJson<{ state: string }>("/api/tunnel"))?.state ?? null, null);
  return aiToolAlert(agent, null, (await readJson<{ clis: { id: string; name: string; installed: boolean }[] }>("/api/clis"))?.clis ?? null);
}

function Banner() {
  const { view, error, current, reload } = useScreenSnapshot<ShellView>();
  const state = current(); // a new object after every read
  const [outage, setOutage] = useState<BlockingAlert | null>(null);
  const [aiTool, setAiTool] = useState<BlockingAlert | null>(null);

  useEffect(() => {
    let live = true;
    if (!state.error) setOutage(null);
    else void fetchObservability("/health").then((health) => live && setOutage(apiAlert(state.error!, health)));
    const agent = state.snapshot?.view.agent;
    if (agent) void readAiToolAlert(agent).then((alert) => live && setAiTool(alert));
    return () => {
      live = false;
    };
  }, [state]);

  const alerts = [error ? outage : null, ...(view?.alerts ?? []), aiTool].filter((a): a is BlockingAlert => a !== null);
  if (!alerts.length) return null;

  return (
    <div role="alert" data-testid="blocking-alerts" className="scope-alert px-4 py-3 text-[var(--action-fg)]">
      <p className="text-base font-extrabold uppercase tracking-wide">SCOPE is not fully working</p>
      <ul className="mt-1 space-y-2">
        {alerts.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm">
              <strong>{a.what}.</strong> {a.why}
            </span>
            {a.renew ? (
              <RenewAccessButton label={a.label} onFinished={() => void reload()} />
            ) : (
              <Link href={a.href} className={buttonVariants({ variant: "outline", size: "sm" })}>
                {a.label}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function BlockingAlerts() {
  return (
    <ScreenSnapshotProvider screen="shell">
      <Banner />
    </ScreenSnapshotProvider>
  );
}
