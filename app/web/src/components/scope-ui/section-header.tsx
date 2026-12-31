import { cn } from "@/lib/cn";

/** Icon + title + optional description — the standard non-hero page/section heading. */
export function SectionHeader({
  icon: Icon,
  title,
  description,
  className,
}: {
  icon?: React.ComponentType<{ className?: string }>;
  title: React.ReactNode;
  description?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn(className)}>
      <div className="flex items-center gap-2.5">
        {Icon && <Icon className="size-5 text-[var(--crimson,var(--brand))]" />}
        <h2 className="font-display text-xl tracking-tight text-landing">{title}</h2>
      </div>
      {description && <p className="mt-1 text-sm text-muted">{description}</p>}
    </div>
  );
}

/** `[icon] SCOPE / Page` top-of-content breadcrumb using the real brand icon. */
export function Breadcrumb({ page }: { page: string }) {
  return (
    <div className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-[0.08em] text-faint">
      <span className="text-[var(--crimson,var(--brand))]">SCOPE</span>
      <span aria-hidden>/</span>
      <span className="text-muted">{page}</span>
    </div>
  );
}
