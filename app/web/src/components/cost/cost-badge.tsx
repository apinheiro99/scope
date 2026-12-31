import { Coins } from "lucide-react";
import { SPEND_COST } from "@/lib/explore-cost";

// Marks an action that spends tokens. Neutral/muted on purpose: it informs, it must not alarm, and it must
// not be crimson, which is reserved for the primary action. Styles live in globals.css (.co-cost).
export function CostBadge({ size = "sm", className = "" }: { size?: "xs" | "sm"; className?: string }) {
  return (
    <span className={`co-cost ${className}`} data-size={size} title={SPEND_COST.tip}>
      <Coins aria-hidden />
      {SPEND_COST.label}
    </span>
  );
}
