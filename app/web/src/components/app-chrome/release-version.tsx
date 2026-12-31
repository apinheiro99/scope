"use client";

import { useEffect, useState } from "react";

// The release running on this host, at the foot of the sidebar (as in REACH and RAG).
export function ReleaseVersion() {
  const [release, setRelease] = useState("");
  useEffect(() => {
    fetch("/api/version")
      .then((r) => r.json())
      .then((d) => setRelease(d?.release || ""))
      .catch(() => {});
  }, []);
  return (
    <div className="flex items-center gap-2.5 border-t border-border px-2.5 pt-3 text-xs leading-snug text-muted" data-testid="release-version">
      <span className="size-2 shrink-0 rounded-full bg-brand" />
      <div>
        <strong className="block text-foreground">SCOPE</strong>
        {release}
      </div>
    </div>
  );
}
