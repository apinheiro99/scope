import { CalendarCheck, Compass, ListChecks, BarChart3, FileText, Settings, Gauge, ScrollText, ListOrdered, AppWindow } from "lucide-react";
import type { ComponentType, SVGProps } from "react";

// Single source of truth for the app's primary destinations — shared by the
// desktop sidebar and the mobile nav so they can never drift.
/** A screen inside a menu entry. `sub` is the path below the entry's own href ("" = the entry itself). */
export type NavTab = { sub: string; label: string };

export type NavItem = {
  href: string;
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  chip?: string;
  tabs?: NavTab[];
  /** Detail pages of this entry that live outside its own href. */
  also?: string[];
};

// Obligatory order (product decision): Today, Pipeline, Explore, Queue, Observability, Config last.
export const NAV_ITEMS: NavItem[] = [
  { href: "/today", label: "Today", icon: CalendarCheck, tabs: [{ sub: "", label: "Actions" }, { sub: "systems", label: "Systems" }] },
  { href: "/pipeline", label: "Pipeline", icon: ListChecks, also: ["/postings", "/apply"], tabs: [{ sub: "", label: "Applications" }, { sub: "followups", label: "Follow-ups" }] },
  { href: "/explore", label: "Explore", icon: Compass, chip: "New", tabs: [{ sub: "", label: "Search" }, { sub: "portals", label: "Portals" }] },
  { href: "/jobs", label: "Queue", icon: ListOrdered },
  { href: "/analytics", label: "Analytics", icon: BarChart3 },
  {
    href: "/observability", label: "Observability", icon: Gauge,
    tabs: [{ sub: "", label: "Overview" }, { sub: "health", label: "Health" }, { sub: "setup", label: "Onboarding" }, { sub: "onboarding", label: "Capacity" }],
  },
  { href: "/logs", label: "Logs", icon: ScrollText },
  { href: "/cv", label: "CV", icon: FileText },
  { href: "/browser", label: "Browser", icon: AppWindow },
  { href: "/config", label: "Config", icon: Settings },
];

export function tabHref(item: NavItem, tab: NavTab): string {
  return tab.sub ? `${item.href}/${tab.sub}` : item.href;
}

/** The entry whose tab strip belongs on this page: only a tab's own page shows it, detail pages do not. */
export function sectionTabs(pathname: string): NavItem | undefined {
  return NAV_ITEMS.find((i) => i.tabs?.some((t) => tabHref(i, t) === pathname));
}

export function isActivePath(href: string, pathname: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function isActiveItem(item: Pick<NavItem, "href" | "also">, pathname: string): boolean {
  return [item.href, ...(item.also ?? [])].some((h) => isActivePath(h, pathname));
}

// The canonical shared app chrome (AppShell: ScopeTopbar + NAV_ITEMS sidebar + circuit background) covers every entry and its pages
// by deriving from NAV_ITEMS — there is no second route list. Only the "/" first-run takeover keeps the plain shell.
export function isPrimaryPath(pathname: string): boolean {
  return NAV_ITEMS.some((i) => isActiveItem(i, pathname));
}
