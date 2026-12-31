import Image from "next/image";
import { cn } from "@/lib/cn";
import { HERO_STATUS_COLOR_VAR, HERO_STATUS_GLOW_FILTER, type HeroTone } from "@/lib/dashboard-card";

/**
 * Shared hero section for SCOPE pages — the SCOPE wordmark, glow, serif
 * status line, subtitle, and a slot for status pills / KPI strips. This is
 * the ONE hero design for the system: pass `tone` (the page's worst
 * ok/attention/error state) and `title` becomes the short status tail
 * ("has blockers", "needs attention", copy.title, …) rendered right after
 * the wordmark, colored/glowed by that tone — see Dashboard's usage for the
 * canonical example. Omitting `tone` falls back to the older free-form
 * kicker+title layout (Observability still uses this shape; migrate it to
 * `tone` when that page gets its own pass — not a reason to keep re-adding
 * free-form heroes elsewhere).
 */
export function Hero({
  tone,
  brandMark,
  kicker,
  title,
  titleClassName,
  subtitle,
  actions,
  children,
  className,
}: {
  tone?: HeroTone; // when set: renders the SCOPE wordmark (glow recolored per tone) as the brand mark, and colors `title` per tone — the system's one hero look
  brandMark?: React.ReactNode; // rendered raw (no chip styling) at the left of the kicker/actions row — ignored when `tone` is set (the wordmark always wins)
  kicker?: React.ReactNode;
  title: React.ReactNode;
  titleClassName?: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}) {
  const resolvedBrandMark = tone ? (
    <Image
      src="/brand/scope-wordmark-full.png"
      alt="SCOPE"
      width={2172}
      height={724}
      className="block h-32 w-auto shrink-0 md:h-52"
      style={{ filter: HERO_STATUS_GLOW_FILTER[tone] }}
    />
  ) : (
    brandMark
  );

  return (
    <section
      className={cn(
        "dot-bg glow-crimson relative overflow-hidden rounded-[var(--radius-xl,1.25rem)] border px-7 py-4 md:px-10 md:py-5",
        "border-[rgba(220,10,45,.14)] bg-[linear-gradient(135deg,rgba(138,0,22,.18)_0%,rgba(220,10,45,.10)_38%,rgba(0,0,0,0)_100%),var(--bg-2,var(--surface))]",
        className,
      )}
    >
      <Image
        src="/brand/scope-icon.png"
        alt=""
        aria-hidden
        width={340}
        height={340}
        className="watermark pointer-events-none absolute -right-8 -top-6 z-0 hidden select-none md:block"
      />
      <div className="relative z-10">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            {resolvedBrandMark}
            {kicker && <span className="kicker">{kicker}</span>}
          </div>
          {actions && <div className="ml-auto flex flex-wrap items-center gap-3">{actions}</div>}
        </div>
        <h1
          className={cn(
            tone
              ? "font-serif-italic -mt-12 block pl-[31rem] text-2xl tracking-tight md:-mt-20 md:pl-[39rem] md:text-4xl"
              : "mt-1 font-[var(--font-display)] text-[length:var(--hero-size,2.4rem)] leading-[var(--hero-leading,0.95)] tracking-[var(--hero-tracking,-0.02em)] text-landing",
            titleClassName,
          )}
          style={tone ? { color: HERO_STATUS_COLOR_VAR[tone] } : undefined}
        >
          {title}
        </h1>
        {subtitle && <p className="mt-2 max-w-2xl text-[15px] leading-relaxed text-muted">{subtitle}</p>}
        {children && <div className={tone ? "mt-10" : "mt-4"}>{children}</div>}
      </div>
    </section>
  );
}
