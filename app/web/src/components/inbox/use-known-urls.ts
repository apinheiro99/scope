"use client";

import { useEffect, useState } from "react";

/** Which of these URLs are already in the inbox, without downloading the inbox. */
export function useKnownUrls(urls: string[]): Set<string> {
  const [known, setKnown] = useState<Set<string>>(() => new Set());
  const key = JSON.stringify(urls);
  useEffect(() => {
    if (key === "[]") return;
    fetch("/api/inbox", { method: "POST", body: `{"urls":${key}}` })
      .then((r) => r.json())
      .then((d) => setKnown(new Set<string>(d.urls ?? [])))
      .catch(() => {});
  }, [key]);
  return known;
}
