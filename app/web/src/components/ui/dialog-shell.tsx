"use client";

// Shared modal/drawer chrome for SCOPE (Taiga #395, Story #386, Epic #309).
// Product rule: equivalent overlays across the app (Config's "Edit schedule"
// modal, Health's issue drawer, and any future one) must look like the same
// system — one opaque panel, one backdrop, one close-button convention.
// Never let a page invent its own backdrop/panel/border/shadow/radius —
// consume DialogShell instead, so a future visual change to the shell
// changes every consumer at once. This mirrors the pre-existing
// schedule-edit-modal.tsx look exactly (that was the approved reference).

import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

export function DialogShell({
  title,
  onClose,
  children,
  maxWidthClassName = "max-w-md",
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  maxWidthClassName?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Move the keyboard into the dialog, unless a field inside already took focus, and give it back to the opener on close.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    if (panel && !panel.contains(opener)) panel.focus();
    return () => opener?.focus();
  }, []);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-end bg-black/65 px-4 py-4 backdrop-blur-sm sm:px-0"
      // Only a press that starts on the backdrop closes: selecting text in a field and releasing outside must not lose the form.
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      // A dialog opened from a clickable row must not trigger that row.
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={`h-full w-full ${maxWidthClassName} overflow-y-auto overscroll-contain rounded-xl border border-dash-border bg-[var(--control-popup-bg)] p-5 shadow-2xl outline-none sm:h-auto sm:max-h-[90vh] sm:rounded-2xl`}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold text-dash-fg">{title}</h3>
          <button type="button" onClick={onClose} className="-mr-2 inline-flex size-9 items-center justify-center rounded-md text-dash-muted transition-colors hover:bg-surface-hover hover:text-dash-fg max-sm:size-11" aria-label="Close">
            <X className="size-4" aria-hidden />
          </button>
        </div>
        <div className="mt-4">{children}</div>
      </div>
    </div>
  );
}
