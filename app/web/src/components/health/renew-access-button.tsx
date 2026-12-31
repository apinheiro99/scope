"use client";

// The Health action "Renew email access" (Story #43): opens the renewal dialog.
import { Button } from "@/components/ui/button";
import { useState } from "react";
import { RenewAccessDialog } from "@/components/health/renew-access-dialog";
import type { OAuthResultView } from "@/lib/gmail-oauth-result";

export function RenewAccessButton({ label, onFinished }: { label: string; onFinished: (view: OAuthResultView) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)} variant="primary" size="sm">
        {label}
      </Button>
      {open && <RenewAccessDialog onClose={() => setOpen(false)} onFinished={onFinished} />}
    </>
  );
}
