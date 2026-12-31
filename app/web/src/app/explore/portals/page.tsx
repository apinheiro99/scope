import { Radar } from "lucide-react";
import { Scope, PageHeader } from "@/components/scope-ui";
import { PortalsView } from "@/components/portals-view";

export const dynamic = "force-dynamic";

export default function PortalsPage() {
  return (
    <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <PageHeader
        title={
          <span className="inline-flex items-center gap-3">
            <Radar className="size-6 text-brand-text" />
            Portals
          </span>
        }
        subtitle={
          <>
            The companies you picked to watch for new roles. Run a health check to catch company boards that have quietly
            broken — a broken link means that company silently disappears from every future scan.
            <br />
            <span className="text-xs text-faint">
              Backed by <code className="text-muted">portals.yml</code> — edit it directly or ask the assistant.
            </span>
          </>
        }
      />
      <div className="mt-6">
        <PortalsView />
      </div>
    </Scope>
  );
}
