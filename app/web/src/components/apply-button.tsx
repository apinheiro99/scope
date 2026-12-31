"use client";

import { Button } from "@/components/ui/button";
import { useRouter } from "next/navigation";
import { Send, Lock } from "lucide-react";
import { useJobs } from "@/components/jobs/job-store";
import { useApply } from "@/components/apply/apply-provider";

// The "Apply" CTA — crimson, paper-plane. Enabled ONLY when the tailored CV
// for THIS offer is ready (the tracker's PDF column is ✅, or a pdf worker for
// this #n just finished). On click it opens the apply form-proxy for the offer
// (where the user reviews and submits it themselves — never auto-submit).
export function ApplyButton({ n, url, company, pdfReady }: { n: string; url?: string; company: string; pdfReady: boolean }) {
  const router = useRouter();
  const { jobs } = useJobs();
  const apply = useApply();

  const pdfJobDone = jobs.some((j) => j.kind === "pdf" && j.input === n && j.status === "done");
  const hasUrl = !!url && /^https?:\/\//i.test(url);
  const ready = (pdfReady || pdfJobDone) && hasUrl;

  if (!ready) {
    return (
      <Button
        disabled
        title={!hasUrl ? "No application URL on this report" : "Generate the tailored CV (PDF) first to apply"}
        variant="outline" size="sm"
      >
        <Lock className="size-3.5" /> Apply
      </Button>
    );
  }
  return (
    <Button
      onClick={() => {
        // n + from ride along so the Apply page can mark this row Applied and
        // return the user to the page they left. Read straight off the handler's
        // own location: usePathname() drops the query and hash, which is where
        // the list filter and the row anchor live.
        const { pathname, search, hash } = window.location;
        apply.open(url!, { prefill: true, company, n, from: `${pathname}${search}${hash}` });
        router.push("/apply");
      }}
      variant="primary" size="sm"
      title="Apply — opens the form pre-filled, you review and submit yourself"
    >
      <Send className="size-3.5" /> Apply
    </Button>
  );
}
