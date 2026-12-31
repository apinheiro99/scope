import { Suspense } from "react";
import { seedScreenSnapshot } from "@/lib/screen-seed";
import { PipelineView } from "@/components/pipeline-view";
import type { PipelineScreenView } from "@/lib/screen-views";

export const dynamic = "force-dynamic"; // always read fresh

const RETRIEVAL_VIEW_OF_TAB: Record<string, string> = { "RATE LIMIT": "rate_limited", UNVERIFIABLE: "unverifiable", MISMATCH: "mismatch", EXPIRED: "expired" };

// Story #880: the Pipeline's first frame is the SAME backend snapshot its refreshes use (no separate page-level read).
export default async function PipelinePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const view = RETRIEVAL_VIEW_OF_TAB[(typeof sp.tab === "string" ? sp.tab : "").toUpperCase()];
  const initial = await seedScreenSnapshot<PipelineScreenView>("pipeline", view ? { view } : {});
  return (
    <Suspense>
      <PipelineView initial={initial} />
    </Suspense>
  );
}
