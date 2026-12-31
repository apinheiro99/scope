import type { HTMLAttributes, Ref } from "react";
import { cn } from "@/lib/cn";

const VARIANTS = {
  /** Quiet panel: the default for every content block. */
  default: "card-surface shadow-[var(--shadow-sm,none)]",
  /** Crimson-framed panel of the Onboarding console. */
  framed: "card-framed",
  /** Placeholder for content that is empty, loading or not set up yet. */
  dashed: "border-dashed border-border bg-surface/30 text-muted",
  /** Highlighted block for the product's own suggestion or selection. */
  accent: "border-brand-text/30 bg-brand-soft",
  /** Inline notices: the outcome of an action or a condition the user must know. */
  good: "border-dash-ok/40 bg-dash-ok-bg",
  warn: "border-dash-warn/40 bg-dash-warn-bg",
  bad: "border-dash-error/40 bg-dash-error-bg",
} as const;

type CardElement = "div" | "section" | "header" | "li" | "ul" | "ol" | "p" | "details";
export type CardVariant = keyof typeof VARIANTS;

/** The one panel of the product. Screens choose a variant and a padding, never their own border, radius or background. */
export function Card({
  as: Tag = "div",
  variant = "default",
  className,
  ...props
}: HTMLAttributes<HTMLElement> & { as?: CardElement; variant?: CardVariant; ref?: Ref<HTMLDivElement>; /** Only for `details`. */ open?: boolean }) {
  const Element = Tag as "div";
  return <Element className={cn("rounded-[var(--radius-lg,1rem)] border p-5 transition-colors", VARIANTS[variant], className)} {...props} />;
}
