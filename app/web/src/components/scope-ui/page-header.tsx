import { cn } from "@/lib/cn";
import { HERO_STATUS_COLOR_VAR, type HeroTone } from "@/lib/dashboard-card";

/**
 * Route-body title row. The global hero (wordmark, slogan, background) belongs to the shared app chrome (AppShell → ScopeTopbar), so a
 * route renders only this lightweight header: its title/status line (colored by `tone`), optional subtitle, actions and status children.
 * It carries no brand asset and no background of its own.
 */
export function PageHeader({
  tone,
  eyebrow,
  title,
  subtitle,
  actions,
  children,
  className,
  ...props
}: Omit<React.HTMLAttributes<HTMLElement>, "title"> & {
  "data-testid"?: string;
  "data-tone"?: string;
  tone?: HeroTone;
  /** Breadcrumb or reference shown above the title. */
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <header className={cn("border-b border-border pb-4", className)} data-testid="page-header" {...props}>
      {eyebrow && <div className="mb-2 text-xs text-muted">{eyebrow}</div>}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h1
          className="font-serif-italic text-2xl tracking-tight md:text-3xl"
          style={tone ? { color: HERO_STATUS_COLOR_VAR[tone] } : undefined}
        >
          {title}
        </h1>
        {actions && <div className="ml-auto flex flex-wrap items-center gap-3">{actions}</div>}
      </div>
      {subtitle && <p className="mt-2 max-w-2xl text-[15px] leading-relaxed text-muted">{subtitle}</p>}
      {children && <div className="mt-4">{children}</div>}
    </header>
  );
}
