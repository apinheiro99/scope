import { Badge } from "@/components/ui/badge";
import { matchTone } from "@/lib/resumes";

export function MatchBadge({ percent }: { percent: number }) {
  return <Badge tone={matchTone(percent)}>{percent}%</Badge>;
}
