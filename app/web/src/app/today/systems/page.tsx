import { redirect } from "next/navigation";
import { doctorState } from "@/lib/scope";
import { hasInboxPostings } from "@/lib/inbox-source";
import { DashboardPage } from "@/components/dashboard/dashboard-page";

export const dynamic = "force-dynamic"; // always read fresh local files at request time

// /dashboard — the operational control-center screen and, for anyone past
// first-run, the app's real landing page (root "/" redirects here). A truly
// empty install still gets the CV-upload takeover at "/" instead, so this
// page bounces back there rather than showing an operational view of nothing.
export default async function Dashboard() {
  // First-run routing only needs existence, not the full ranked inbox. The screen itself comes from /screens/dashboard.
  const { phase } = await doctorState(await hasInboxPostings());
  if (phase === "first-run") redirect("/");

  return <DashboardPage />;
}
