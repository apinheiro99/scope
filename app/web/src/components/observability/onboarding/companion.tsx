import { buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/scope-ui";
import Link from "next/link";
import "./onboarding.css";

/** Health owns the logs. This is a link, not a second implementation. */
export function CompanionLinks() {
  return (
    <section aria-label="Companion surfaces" data-testid="onb-companions">
      <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
        <div>
          <h2 className="text-sm font-semibold text-landing">Logs</h2>
          <p className="mt-1 text-xs text-muted">Logs are rotating debug records for investigation, not a metrics source. Nothing on this page is computed from them.</p>
        </div>
        <Link href="/observability/health" className={buttonVariants({ variant: "outline", size: "sm" })} data-testid="onb-link-logs">Open Logs (Health)</Link>
      </Card>
    </section>
  );
}
