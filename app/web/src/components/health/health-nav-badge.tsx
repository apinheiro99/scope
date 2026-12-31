"use client";

// Small pill badge for the sidebar's Health nav item — red when any
// Error/blocking issue exists, amber if only Attention-level issues, no
// badge otherwise. The count is computed by the backend (screen "shell", the
// same issues Health renders); the badge asks once per navigation, it is not a
// periodic subscriber (Story #880: only the active screen polls).
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { fetchScreenSnapshot } from "@/lib/observability";
import type { ShellView } from "@/lib/screen-views";

export function HealthNavBadge() {
  const [badge, setBadge] = useState<ShellView["healthBadge"]>(null);
  const pathname = usePathname();

  useEffect(() => {
    let cancelled = false;
    void fetchScreenSnapshot<ShellView>("shell").then((r) => {
      if (!cancelled && r.state === "ok") setBadge(r.data.view.healthBadge);
    });
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  if (!badge) return null;

  return (
    <span
      className="ml-auto inline-flex min-w-[1.1rem] items-center justify-center rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none"
      style={badge.color === "red" ? { backgroundColor: "var(--action-danger)", color: "var(--action-fg)" } : { backgroundColor: "var(--attention)", color: "var(--bg)" }}
      aria-label={`${badge.count} health issue${badge.count === 1 ? "" : "s"}`}
    >
      {badge.count}
    </span>
  );
}
