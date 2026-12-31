import type { ComponentType, HTMLAttributes, SVGProps } from "react";
import { cn } from "@/lib/cn";

export type BadgeTone = "good" | "warn" | "bad" | "info" | "accent" | "muted";

const TONES: Record<BadgeTone, string> = {
  good: "border-dash-ok/35 bg-dash-ok-bg text-dash-ok",
  warn: "border-dash-warn/35 bg-dash-warn-bg text-dash-warn",
  bad: "border-dash-error/35 bg-dash-error-bg text-dash-error",
  info: "border-dash-info/35 bg-dash-info-bg text-dash-info",
  accent: "border-brand-text/35 bg-dash-primary-bg text-brand-text",
  muted: "border-dash-border bg-dash-neutral-bg text-dash-neutral",
};

const SIZES = {
  sm: "px-2 py-0.5 text-[11px]",
  md: "px-2.5 py-1 text-xs",
} as const;

/**
 * The one pill of the product: shape, size and tone live here. StatusBadge, StatusPill and the Onboarding
 * state pills only map their own vocabulary to a tone and a label, then render this.
 */
export function Badge({
  className,
  tone = "muted",
  size = "sm",
  icon: Icon,
  dot = false,
  children,
  ...props
}: HTMLAttributes<HTMLSpanElement> & {
  tone?: BadgeTone;
  size?: keyof typeof SIZES;
  icon?: ComponentType<SVGProps<SVGSVGElement>>;
  dot?: boolean;
}) {
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border font-semibold tabular-nums", SIZES[size], TONES[tone], className)}
      {...props}
    >
      {Icon && <Icon className="size-3.5 shrink-0" aria-hidden />}
      {dot && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />}
      {children}
    </span>
  );
}
