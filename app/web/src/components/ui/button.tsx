import type { ButtonHTMLAttributes } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/cn";

/**
 * The one button of the product. A screen picks a variant and a size and adds only layout classes. A link that looks like a button
 * uses `buttonVariants` on the anchor.
 */
export const buttonVariants = cva(
  "inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-transparent font-medium transition-colors duration-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-text focus-visible:ring-offset-2 focus-visible:ring-offset-background max-sm:min-h-[44px]",
  {
    variants: {
      variant: {
        /** The one main action of a view. */
        primary: "bg-action-primary text-action-fg hover:bg-action-primary-hover",
        /** A suggested action that repeats, such as one per row. */
        soft: "bg-brand-soft text-brand-text hover:border-brand-text/40",
        outline: "border-border bg-surface text-foreground hover:bg-surface-hover",
        ghost: "text-muted hover:bg-surface-hover hover:text-foreground",
        danger: "bg-action-danger text-action-fg hover:bg-action-danger-hover",
        /** Opens a destructive flow that asks for confirmation. */
        "danger-outline": "border-dash-error/50 text-dash-error hover:bg-dash-error-bg",
      },
      size: { md: "px-3 py-2 text-sm", sm: "px-2.5 py-1 text-xs", icon: "p-1.5 max-sm:min-w-[44px]" },
    },
    defaultVariants: { variant: "primary", size: "md" },
  },
);

export type ButtonVariants = VariantProps<typeof buttonVariants>;

export function Button({ variant, size, className, type = "button", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & ButtonVariants) {
  return <button type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
