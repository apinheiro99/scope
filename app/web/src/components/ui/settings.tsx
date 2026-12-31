"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Settings2 } from "lucide-react";
import { Card } from "@/components/scope-ui/card";
import { Button } from "./button";
import { DialogShell } from "./dialog-shell";

/** One group of settings: what it is about, then its fields. Changes save themselves (lib/use-autosave.ts), so there is no button here. */
export function SettingsSection({ id, title, description, children, ...props }: { id: string; title: string; description: string; children: ReactNode; "data-testid"?: string }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-24" {...props}>
      <h2 id={`${id}-title`} className="text-base font-semibold text-foreground">{title}</h2>
      <p className="mb-3 mt-1 max-w-prose text-sm text-muted">{description}</p>
      {children}
    </section>
  );
}

/** The fields of a section, one per row. */
export function SettingsList({ children }: { children: ReactNode }) {
  return <Card className="divide-y divide-border px-4 py-0">{children}</Card>;
}

/** Name and explanation on the left, the control (or the plain value) on the right. `htmlFor` names the control. */
export function SettingRow({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor?: string; children: ReactNode }) {
  const Label = htmlFor ? "label" : "span";
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3">
      <div className="min-w-0 max-w-prose flex-1 basis-48">
        <Label htmlFor={htmlFor} className="text-sm font-medium text-foreground">{label}</Label>
        {hint && <p className="mt-0.5 text-xs text-muted">{hint}</p>}
      </div>
      <div className="flex items-center gap-2 text-sm text-foreground">{children}</div>
    </div>
  );
}

/** A screen's own settings: a button for its corner that opens them in the side panel. A link to `#<hash>` opens it too. */
export function ScreenSettings({ title, hash, children }: { title: string; hash: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const openFromLink = () => { if (window.location.hash === `#${hash}`) setOpen(true); };
    openFromLink();
    window.addEventListener("hashchange", openFromLink);
    return () => window.removeEventListener("hashchange", openFromLink);
  }, [hash]);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)} data-testid="screen-settings">
        <Settings2 className="size-3.5" aria-hidden /> Settings
      </Button>
      {open && (
        <DialogShell title={title} maxWidthClassName="max-w-xl" onClose={() => setOpen(false)}>
          <div className="space-y-8">{children}</div>
        </DialogShell>
      )}
    </>
  );
}
