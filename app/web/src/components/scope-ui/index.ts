// SCOPE UI foundation — barrel export.
//
// Usage for any new SCOPE page: wrap the page root in <Scope>, build the
// top of the page from <Hero> (+ <StatusPill> for state chips and
// <MetricCard> for a KPI strip), and use <Card> for panels below it.
// Tokens live in src/styles/tokens.css (imported globally by
// src/app/globals.css); nothing here depends on /scope/temp.
export { Scope } from "./scope";
export { Card, type CardVariant } from "./card";
export { DataTable, type TableColumn, type SortDirection } from "./data-table";
export { Hero } from "./hero";
export { PageHeader } from "./page-header";
export { StatusPill, type Status } from "./status-pill";
export { MetricCard, type MetricTone } from "./metric-card";
export { SectionHeader, Breadcrumb } from "./section-header";
export { NoDataState, ErrorState, UnreachableState, EmptyState } from "./states";
export { DataList } from "./data-list";
export { StatusBadge } from "./status-badge";
