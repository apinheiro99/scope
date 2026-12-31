const TITLE_KEYS = ["name", "title", "label", "provider", "algoVersion", "classification", "id"];

function isPlainValue(v: unknown): boolean {
  return v === null || typeof v !== "object";
}

function pickTitle(record: Record<string, unknown>): { key: string | null; value: string | null } {
  for (const key of TITLE_KEYS) {
    const v = record[key];
    if (typeof v === "string" && v.length > 0) return { key, value: v };
  }
  return { key: null, value: null };
}

/**
 * One record rendered as a readable row: a title (if the record has a
 * name/provider/label-shaped field), its primitive fields as a compact
 * key/value grid, and anything nested tucked behind a collapsed "Raw
 * payload" — never the whole object dumped as the primary content.
 */
function RecordRow({ record }: { record: Record<string, unknown> }) {
  const { key: titleKey, value: title } = pickTitle(record);
  const entries = Object.entries(record).filter(([k]) => k !== titleKey);
  const primitive = entries.filter(([, v]) => isPlainValue(v));
  const nested = entries.filter(([, v]) => !isPlainValue(v));
  return (
    <div className="rounded-[var(--radius-md,.75rem)] border border-border/70 bg-foreground/[0.03] p-3">
      {title && <p className="text-sm font-medium text-landing">{title}</p>}
      {primitive.length > 0 && (
        <dl className={`grid grid-cols-2 gap-x-4 gap-y-1 text-xs ${title ? "mt-1.5" : ""}`}>
          {primitive.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-faint">{k}</dt>
              <dd className="truncate text-muted" title={String(v)}>
                {String(v)}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {nested.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-[11px] font-medium uppercase tracking-wide text-faint">
            Raw payload ({nested.length} field{nested.length === 1 ? "" : "s"})
          </summary>
          <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap text-[11px] text-muted">
            {JSON.stringify(Object.fromEntries(nested), null, 2)}
          </pre>
        </details>
      )}
    </div>
  );
}

/**
 * Readable renderer for observability payloads — array-shaped data becomes a
 * list of record rows, object-shaped data becomes one row, primitives render
 * as-is. Raw JSON survives only as a secondary, collapsed detail per record,
 * never as the panel's primary content.
 */
export function DataList({ data }: { data: unknown }) {
  if (Array.isArray(data)) {
    if (data.length === 0) return <p className="text-sm text-muted">Empty list.</p>;
    return (
      <div className="max-h-80 space-y-2 overflow-auto pr-1">
        {data.map((row, i) =>
          row && typeof row === "object" ? (
            <RecordRow key={i} record={row as Record<string, unknown>} />
          ) : (
            <p key={i} className="text-sm text-landing">
              {String(row)}
            </p>
          ),
        )}
      </div>
    );
  }
  if (data && typeof data === "object") {
    const entries = Object.entries(data as Record<string, unknown>);
    // A single key wrapping an array (e.g. `{ schedulers: [...] }`) is a
    // common API envelope shape — unwrap it so the list renders directly
    // instead of collapsing the whole thing behind "Raw payload".
    if (entries.length === 1 && Array.isArray(entries[0][1])) {
      const [key, arr] = entries[0];
      return (
        <div>
          <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-faint">{key}</p>
          <DataList data={arr} />
        </div>
      );
    }
    return <RecordRow record={data as Record<string, unknown>} />;
  }
  return <p className="text-sm text-landing">{String(data)}</p>;
}
