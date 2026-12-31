import { doctorState } from "@/lib/scope";
import { OnboardingBanner } from "@/components/onboarding-banner";
import { FirstRunHome } from "@/components/home/first-run-home";
import { loadApplications } from "@/lib/application-source";
import { hasInboxPostings } from "@/lib/inbox-source";
import { TodayDashboard } from "@/components/home/today-dashboard";

export const dynamic = "force-dynamic"; // always read fresh local files at request time (never at build — CI has no user data)

// Today is the day-focused action queue and the app's landing screen; the system tab (/today/systems) is its second view.
export default async function TodayPage() {
  const applications = await loadApplications();
  const { phase, onboardingNeeded } = await doctorState(await hasInboxPostings("pending"));
  if (phase === "first-run") return <FirstRunHome />;

  return (
    <>
      {onboardingNeeded && <OnboardingBanner />}
      <TodayDashboard applications={applications} inBetween={phase === "in-between"} />
    </>
  );
}
