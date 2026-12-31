"use client";

import { useJobs } from "@/components/jobs/job-store";
import { Badge } from "@/components/ui/badge";

/** How many items are still in line. */
export function QueueNavBadge() {
  const waiting = useJobs().jobs.filter((j) => j.waiting).length;
  if (!waiting) return null;
  return <Badge tone="accent" size="sm" className="ml-auto">{waiting}</Badge>;
}
