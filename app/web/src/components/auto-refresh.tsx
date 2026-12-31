"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ownsSnapshot } from "@/lib/screen-routes";
import { subscribeLive } from "@/lib/live-refresh";

/**
 * Re-reads the server-rendered data of the open page on the site's one clock (src/lib/live-refresh.ts), so no page needs a
 * manual reload. Client state (filters, scroll, text being typed) is kept; a tick is skipped while a field has the focus.
 * A screen that renders ONE backend snapshot (lib/screen-routes.ts) refreshes through its snapshot provider instead, so
 * it never gets both a snapshot request and a page re-render per tick (Story #880).
 */
export function AutoRefresh() {
  const router = useRouter();
  const pathname = usePathname();
  const owned = ownsSnapshot(pathname);
  useEffect(() => {
    if (owned) return;
    return subscribeLive(() => {
      const el = document.activeElement as HTMLElement | null;
      const typing = !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
      if (!typing) router.refresh();
    });
  }, [router, owned]);
  return null;
}
