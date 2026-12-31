"use client";

import { useEffect, useState } from "react";
import { Check, CircleDashed } from "lucide-react";
import { Card } from "@/components/scope-ui";
import type { TunnelState } from "@/lib/tunnel-status";

const LABEL: Record<TunnelState, string> = { on: "On", "not-ready": "Not ready", off: "Off" };

/** ChatGPT reaching SCOPE (MCP tunnel), the preferred AI tool: it takes the work from the queue, SCOPE runs nothing. */
export function ChatGptTunnelCard({ selected, onChoose }: { selected: boolean; onChoose: () => void }) {
  const [state, setState] = useState<TunnelState | null>(null);

  useEffect(() => {
    fetch("/api/tunnel")
      .then((r) => r.json())
      .then((d: { state: TunnelState }) => setState(d.state))
      .catch(() => setState(null));
  }, []);

  return (
    <Card variant={selected ? "accent" : "default"} className="flex items-center gap-3 px-4 py-3 text-sm">
      {state === "on" ? <Check className="size-4 shrink-0 text-dash-ok" /> : <CircleDashed className="size-4 shrink-0 text-faint" />}
      <button type="button" aria-pressed={selected} onClick={onChoose} className="flex-1 text-left max-sm:min-h-[44px]">
        <span className="block font-medium text-foreground">ChatGPT tunnel (preferred)</span>
        <span className="block text-xs text-faint">AI tasks wait in the Queue until ChatGPT takes them.</span>
      </button>
      <span className="text-xs text-muted">{selected ? "In use · " : ""}{state ? LABEL[state] : "Checking…"}</span>
    </Card>
  );
}
