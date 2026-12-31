import { redirect } from "next/navigation";
import { doctorState } from "@/lib/scope";
import { hasInboxPostings } from "@/lib/inbox-source";
import { FirstRunHome } from "@/components/home/first-run-home";

export const dynamic = "force-dynamic"; // always read fresh local files at request time (never at build — CI has no user data)

// Root ("/"): the CV-upload takeover for a truly empty install — value before
// commitment. Once there's a CV or any data, root hands off to /today.
export default async function Home() {
  const { phase } = await doctorState(await hasInboxPostings("pending"));
  if (phase === "first-run") return <FirstRunHome />;
  redirect("/today");
}
