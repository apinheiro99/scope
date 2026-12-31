"use client";

// The retained log files. One is read only when it is picked, and only its end.
import { useState } from "react";
import { DialogShell } from "@/components/ui/dialog-shell";
import { fetchObservability } from "@/lib/observability";
import type { ObservabilityResult } from "@/lib/observability-result";
import type { LogFile, RawLogView } from "@/lib/screen-views";

const kilobytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024)).toLocaleString("en-US")} KB`;

export function RawLogs({ files, onClose }: { files: LogFile[]; onClose: () => void }) {
  const [picked, setPicked] = useState<{ name: string; result: ObservabilityResult<RawLogView> | null } | null>(null);
  const open = async (name: string) => {
    setPicked({ name, result: null });
    const result = await fetchObservability<RawLogView>(`/log-files/${encodeURIComponent(name)}`);
    setPicked((current) => (current?.name === name ? { name, result } : current));
  };
  return (
    <DialogShell title="Raw logs" onClose={onClose} maxWidthClassName="max-w-4xl">
      {files.length === 0 && <p className="text-sm text-muted">No log file yet.</p>}
      <ul className="max-h-48 overflow-auto text-xs">
        {files.map((f) => (
          <li key={f.name}>
            <button type="button" onClick={() => void open(f.name)} aria-pressed={picked?.name === f.name}
              className="flex w-full justify-between gap-3 rounded px-2 py-1 text-left hover:bg-surface-hover aria-pressed:bg-surface-hover max-sm:min-h-11">
              <span>{f.name}</span>
              <span className="text-muted">{kilobytes(f.bytes)}</span>
            </button>
          </li>
        ))}
      </ul>
      {picked && <RawFile result={picked.result} name={picked.name} />}
    </DialogShell>
  );
}

function RawFile({ result, name }: { result: ObservabilityResult<RawLogView> | null; name: string }) {
  if (!result) return <p className="mt-3 text-sm text-muted">Reading {name}…</p>;
  if (result.state !== "ok") return <p className="mt-3 text-sm text-dash-error">{result.reason}</p>;
  const { text, partial } = result.data;
  return (
    <div className="mt-3">
      <p className="mb-1 flex justify-between gap-3 text-xs text-muted">
        <span>{partial ? "End of the file only." : "Whole file."} Secret-looking values are hidden.</span>
        <a className="underline" download={name} href={`data:text/plain;charset=utf-8,${encodeURIComponent(text)}`}>Download</a>
      </p>
      <pre className="max-h-[45vh] overflow-auto rounded-md border p-2 text-[11px]" data-testid="raw-log">{text}</pre>
    </div>
  );
}
