import { cn } from "@/lib/cn";

/** The one on/off control. It shows `checked` as given: the owner decides when a change is real. */
export function Switch({ checked, onChange, label, disabled, className, ...props }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn("inline-flex shrink-0 cursor-pointer items-center rounded-full disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-[44px]", className)}
      {...props}
    >
      <span className={cn("relative h-5 w-9 rounded-full transition-colors", checked ? "bg-dash-ok" : "bg-dash-neutral/50")}>
        <span className={cn("absolute left-0.5 top-0.5 size-4 rounded-full bg-white transition-transform", checked && "translate-x-4")} />
      </span>
    </button>
  );
}
