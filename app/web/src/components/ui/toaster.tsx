"use client";

import { useSyncExternalStore } from "react";
import { cn } from "@/lib/cn";
import { currentToast, hideToast, subscribeToast } from "@/lib/toast";

const TONE = {
  busy: "border-border bg-[var(--control-popup-bg)] text-foreground",
  ok: "border-dash-ok/40 bg-[var(--control-popup-bg)] text-dash-ok",
  error: "border-dash-error/50 bg-[var(--control-popup-bg)] text-dash-error",
} as const;

/** The app's one notice, top right: fades in, stays, fades out. It never takes focus; a click closes it. */
export function Toaster() {
  const toast = useSyncExternalStore(subscribeToast, currentToast, () => null);
  return (
    <div className="pointer-events-none fixed right-4 top-[calc(env(safe-area-inset-top)+1rem)] z-[70] max-w-[min(26rem,calc(100vw-2rem))]" role={toast?.tone === "error" ? "alert" : "status"} aria-live={toast?.tone === "error" ? "assertive" : "polite"}>
      <div
        data-testid="toast"
        data-visible={toast?.visible ?? false}
        onClick={hideToast}
        className={cn(
          "rounded-full border px-4 py-2 text-sm font-medium shadow-lg transition-opacity duration-300 motion-reduce:transition-none",
          toast?.tone === "error" && "rounded-xl",
          toast?.visible ? "pointer-events-auto cursor-pointer opacity-100" : "opacity-0",
          TONE[toast?.tone ?? "ok"],
        )}
      >
        {toast?.message}
      </div>
    </div>
  );
}
