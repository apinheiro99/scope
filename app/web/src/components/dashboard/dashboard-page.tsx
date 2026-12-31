"use client";

import { Scope, PageHeader } from "@/components/scope-ui";
import { ScreenFreshness, ScreenSnapshotProvider, useScreenSnapshot } from "@/components/screen/screen-snapshot";
import type { DashboardView } from "@/lib/screen-views";
import { NextActionsQueueCard } from "./next-actions-queue-card";
import { TodaySummaryCards, type TodaySummary } from "./today-summary-cards";
import { HeroSystemCards } from "./hero-system-cards";

// Dashboard — the operational control-center screen (Story: Add Dashboard
// command center as SCOPE landing page). Answers, in ~10 seconds: is it
// running, is the data fresh, what changed today, what do I do now. Story #880:
// the backend composes the whole screen (systems, headline, next action and the
// Today counters) as ONE snapshot; this page only renders it. Nothing here is a
// mock or an invented placeholder.
export function DashboardPage() {
  return (
    <ScreenSnapshotProvider screen="dashboard">
      <DashboardBody />
    </ScreenSnapshotProvider>
  );
}

function DashboardBody() {
  const { view, error } = useScreenSnapshot<DashboardView>();

  if (!view) {
    return (
      <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
        <PageHeader tone="unknown" title={error ? "Dashboard unavailable" : "Checking systems…"} actions={<ScreenFreshness />}>
          {error && <p role="alert" className="text-sm text-dash-error" data-testid="screen-error">{error}</p>}
        </PageHeader>
      </Scope>
    );
  }

  const { systems, overview, nextAction, summary } = view;
  const todaySummary: TodaySummary = {
    awaitingDecision: summary.awaitingDecision,
    followUpsDue: summary.followUpsDue ?? 0,
    freshMatches: summary.freshMatches,
    appliedPipeline: summary.appliedPipeline,
  };

  return (
    <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <PageHeader tone={overview.tone} title={overview.title} actions={<ScreenFreshness />}>
        <HeroSystemCards systems={systems} />
      </PageHeader>

      <div className="mt-3 flex flex-col gap-3">
        <TodaySummaryCards summary={todaySummary} />
          <NextActionsQueueCard
            action={nextAction}
            followUpsDue={summary.followUpsDue ?? 0}
            freshMatches={summary.freshMatches}
            appliedPipeline={summary.appliedPipeline}
            hasAttention={overview.counts.attention > 0 || overview.counts.critical > 0}
            hasUnknown={overview.counts.unknown > 0}
          />
      </div>
    </Scope>
  );
}
