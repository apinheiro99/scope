"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/cn";
import { sectionTabs, tabHref } from "@/lib/nav-items";

/** The screens of the current menu entry, above the page. */
export function SectionTabs() {
  const pathname = usePathname();
  const item = sectionTabs(pathname);
  if (!item?.tabs) return null;
  return (
    <nav aria-label={`${item.label} sections`} className="flex flex-wrap gap-1 border-b border-border px-4 pt-3 sm:px-6">
      {item.tabs.map((tab) => {
        const href = tabHref(item, tab);
        const active = href === pathname;
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm transition-colors max-sm:min-h-[44px]",
              active ? "border-brand text-brand-text font-medium" : "border-transparent text-muted hover:text-foreground",
            )}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
