"use client";

// Onboarding (Taiga SCOPE Task #787, Story #780): queue/worker truth plus the canonical Lane Strategy Catalog, nothing else. Everything is drawn
// from the canonical read models by the console; the old diagnostics (runs, recipes, re-evaluation cases, providers table, pool, throttling,
// glossary) were removed here: the Worker Pool lives in Observability and strategy health is a Catalog column.
import { Scope } from "@/components/scope-ui";
import { OnboardingConsole } from "@/components/onboarding/console/console";

export function OnboardingPage() {
  return (
    <Scope className="w-full">
      <OnboardingConsole />
    </Scope>
  );
}
