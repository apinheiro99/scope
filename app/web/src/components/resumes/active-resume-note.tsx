import Link from "next/link";
import { activeResume, isMatching, type ResumesView } from "@/lib/resumes";

/** Says which resume the percentages belong to, and how far the background matching is. */
export function ActiveResumeNote({ view }: { view: ResumesView }) {
  const active = activeResume(view);
  return (
    <p className="text-xs text-muted" data-testid="active-resume">
      {active ? <>Match with <Link href="/cv" className="font-medium text-foreground hover:underline">{active.name}</Link></> : <Link href="/cv" className="hover:underline">Add a resume to see match percentages</Link>}
      {isMatching(view) && view.progress && <span className="tabular-nums"> · matching {view.progress.done} of {view.progress.total}</span>}
    </p>
  );
}
