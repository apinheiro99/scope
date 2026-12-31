import { Scope } from "@/components/scope-ui";
import { ObservabilityView } from "@/components/observability/observability-view";

export const dynamic = "force-dynamic";

export default function ObservabilityPage() {
  return (
    <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <ObservabilityView />
    </Scope>
  );
}
