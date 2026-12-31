"use client";

import { Badge } from "@/components/ui/badge";
import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/cn";
import { AssistantConsole } from "@/components/assistant-console";
import { MobileNav } from "@/components/mobile-nav";
import { JobsProvider } from "@/components/jobs/job-store";
import { PipelineProvider } from "@/components/pipeline/pipeline-provider";
import { ApplyProvider } from "@/components/apply/apply-provider";
import { ExploreProvider } from "@/components/explore/explore-provider";
import { FirstScoreView } from "@/components/explore/first-score-view";
import { WorkerPills } from "@/components/jobs/worker-pills";
import { QueueNavBadge } from "@/components/jobs/queue-nav-badge";
import { NAV_ITEMS, isActiveItem, isPrimaryPath } from "@/lib/nav-items";
import { HealthNavBadge } from "@/components/health/health-nav-badge";
import { BlockingAlerts } from "@/components/app-chrome/blocking-alerts";
import { SectionTabs } from "@/components/app-chrome/section-tabs";
import { ScopeTopbar } from "@/components/app-chrome/scope-topbar";
import { CoMark } from "@/components/co-mark";
import { ReleaseVersion } from "@/components/app-chrome/release-version";

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  // The SCOPE identity (near-black shell, crimson accents) is opt-in per
  // route via the .scope class (see src/styles/tokens.css). Applying it
  // here, at the shell root, keeps the sidebar and the main background as
  // one consistent black surface on the pages that use it — instead of the
  // page content going black while the sidebar stays on the app's default
  // (lighter) dark tokens. Every other route is completely unaffected.
  // The shared chrome follows the approved reference mock (components/app-chrome/scope-chrome.css) and covers every NAV_ITEMS route
  // (Story #858 / Task #859); only routes outside NAV_ITEMS keep the plain shell (see isPrimaryPath).
  const chrome = isPrimaryPath(pathname);
  return (
    <JobsProvider>
      <PipelineProvider>
      <ApplyProvider>
      <ExploreProvider>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-surface focus:px-4 focus:py-2 focus:text-sm focus:text-foreground"
      >
        Skip to content
      </a>
      <MobileNav />
      <div className={cn("flex min-h-screen", chrome && "scope scope-chrome bg-[var(--bg)] flex-col")}>
        {chrome && <ScopeTopbar />}
        <div className="flex min-w-0 flex-1">
        <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col overflow-y-auto border-r border-border bg-surface/30 p-4 md:flex">
          {!chrome && (
            <>
              {/* SCOPE identity: sidebar shows only the icon+wordmark lockup — no
                  tagline (illegible at sidebar scale) and no caption below it
                  (docs/ARCHITECTURE.md#web-design-system: "Logo only"). scope-sidebar-logo.png is
                  the tagline-free crop of the approved source art, shown full
                  with object-contain so it never clips. */}
              <Link
                href="/"
                className="mb-8 flex items-center justify-center rounded-xl border border-border bg-black px-4 py-5"
                aria-label="SCOPE home"
              >
                <Image
                  src="/brand/scope-sidebar-logo.png"
                  alt="SCOPE"
                  width={1848}
                  height={510}
                  className="h-10 w-full object-contain"
                  priority
                />
              </Link>
            </>
          )}
          <nav aria-label="Main" className="flex flex-col gap-1">
            {NAV_ITEMS.map(({ href, label, icon: Icon, chip, also }) => {
              const active = isActiveItem({ href, also }, pathname);
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors",
                    active
                      ? "bg-brand-soft text-brand-text font-medium shadow-[inset_2px_0_0_var(--brand)]"
                      : "text-muted hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  <Icon className="size-4" />
                  {label}
                  {chip && (
                    <Badge tone="accent" size="sm" className="ml-auto">{chip}</Badge>
                  )}
                  {href === "/observability" && <HealthNavBadge />}
                  {href === "/jobs" && <QueueNavBadge />}
                </Link>
              );
            })}
          </nav>

          <WorkerPills />

          <div className="mt-auto space-y-3 pt-4">
            {chrome && (
              <button
                onClick={() => window.dispatchEvent(new CustomEvent("co-assistant"))}
                className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-muted transition-colors hover:bg-surface-hover hover:text-foreground"
                aria-label="Open assistant"
              >
                <CoMark size={18} /> Ask
              </button>
            )}
            <ReleaseVersion />
          </div>
        </aside>
        <main id="main-content" className="min-w-0 flex-1 overflow-x-hidden">
          <BlockingAlerts />
          <SectionTabs />
          {children}
        </main>
        </div>
        <AssistantConsole launcherMode={chrome ? "mobile-only" : "all"} />
        <FirstScoreView />
      </div>
      </ExploreProvider>
      </ApplyProvider>
      </PipelineProvider>
    </JobsProvider>
  );
}
