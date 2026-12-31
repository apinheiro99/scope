import type { HTMLAttributes, ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { cn } from "@/lib/cn";

export type SortDirection = "asc" | "desc";

export type TableColumn<K extends string = string> = {
  key: K;
  label: ReactNode;
  /** Kept for screen readers only: checkbox, expander and icon columns. */
  hideLabel?: boolean;
  sortable?: boolean;
  align?: "left" | "center" | "right";
  className?: string;
};

const DENSITY = {
  comfortable: "text-sm [&_td]:px-3 [&_td]:py-2.5 [&_th]:px-3 [&_th]:py-2.5",
  compact: "text-xs [&_td]:px-2 [&_td]:py-1.5 [&_th]:px-2 [&_th]:py-1.5",
} as const;

const ALIGN = { left: "text-left", center: "text-center", right: "text-right" } as const;
const ARIA_SORT = { asc: "ascending", desc: "descending" } as const;

function SortButton<K extends string>({ column, direction, onSort }: { column: TableColumn<K>; direction: SortDirection | null; onSort: (key: K) => void }) {
  const Icon = direction === "asc" ? ArrowUp : direction === "desc" ? ArrowDown : ChevronsUpDown;
  return (
    <button
      type="button"
      data-sort-key={column.key}
      onClick={() => onSort(column.key)}
      className={cn("inline-flex cursor-pointer items-center gap-1 uppercase tracking-wide hover:text-foreground max-sm:min-h-[44px]", direction && "text-foreground")}
    >
      {column.label}
      <Icon aria-hidden className={cn("size-3", !direction && "opacity-60")} />
    </button>
  );
}

/**
 * The one table of the product: header, sort arrow, density, horizontal scroll, and the empty and loading rows. The screen renders its
 * own `<tr>` rows as children and decides what a click on a sortable header means; it sets no cell padding, borders or header style.
 */
export function DataTable<K extends string>({
  columns,
  sort,
  onSort,
  density = "comfortable",
  loading = false,
  empty = "Nothing here yet.",
  className,
  tableClassName,
  scrollProps,
  children,
  "data-testid": testId,
}: {
  columns: readonly TableColumn<K>[];
  sort?: { key: string; dir: SortDirection } | null;
  onSort?: (key: K) => void;
  density?: keyof typeof DENSITY;
  loading?: boolean;
  empty?: ReactNode;
  /** The scroll container, for example `max-h-96` to scroll the rows under the sticky header. */
  className?: string;
  /** The table itself, for example its `min-w-*`. */
  tableClassName?: string;
  /** Test id and scroll handler of the scroll container. */
  scrollProps?: HTMLAttributes<HTMLDivElement> & { "data-testid"?: string };
  children?: ReactNode;
  "data-testid"?: string;
}) {
  const hasRows = Array.isArray(children) ? children.flat().some(Boolean) : Boolean(children);
  return (
    <div {...scrollProps} className={cn("overflow-auto", className)}>
      <table className={cn("w-full border-separate border-spacing-0", DENSITY[density], tableClassName)} data-testid={testId}>
        <thead>
          <tr>
            {columns.map((column) => {
              const direction = sort?.key === column.key ? sort.dir : null;
              return (
                <th
                  key={column.key}
                  scope="col"
                  aria-sort={column.sortable ? (direction ? ARIA_SORT[direction] : "none") : undefined}
                  className={cn(
                    "sticky top-0 z-10 whitespace-nowrap border-b border-border bg-[var(--control-popup-bg)] text-[11px] font-medium uppercase tracking-wide text-muted",
                    ALIGN[column.align ?? "left"],
                    column.className,
                  )}
                >
                  {column.sortable && onSort ? <SortButton column={column} direction={direction} onSort={onSort} /> : column.hideLabel ? <span className="sr-only">{column.label}</span> : column.label}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="[&>tr:not(:last-child)>*]:border-b [&>tr>*]:border-border">
          {hasRows ? children : (
            <tr>
              <td colSpan={columns.length} className="text-muted" aria-busy={loading}>{loading ? "Loading…" : empty}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
