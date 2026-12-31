import { cn } from "@/lib/cn";

/** A small set of exclusive options shown side by side. The caller decides whether a second click clears the choice. */
export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  className,
  "aria-label": label,
}: {
  options: readonly { value: T; label: string }[];
  value: T | null;
  onChange: (value: T) => void;
  className?: string;
  "aria-label": string;
}) {
  return (
    <div role="group" aria-label={label} className={cn("inline-flex shrink-0 rounded-md border border-border bg-surface p-0.5", className)}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className={cn(
            "cursor-pointer rounded px-2.5 py-1 text-xs font-medium transition-colors max-sm:min-h-[44px]",
            option.value === value ? "bg-brand-soft text-brand-text" : "text-muted hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
