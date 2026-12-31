import { Scope } from "@/components/scope-ui";
import { OnboardingObservabilityView } from "@/components/observability/onboarding-observability-view";

export const dynamic = "force-dynamic";

export default function OnboardingObservabilityPage() {
  return (
    <Scope className="w-full px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <OnboardingObservabilityView />
    </Scope>
  );
}
