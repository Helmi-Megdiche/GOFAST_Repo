import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "../lib/cn";
import { TableFits } from "./table-fits";

// Stacked mode: the region is a container (`@container`, `group/table`) and below the
// width `--container-cards` (600 px, 480 in the back office) the table, its rows and cells turn into block cards. The variants are written out in
// full so Tailwind can see them.

export function Table({
  label,
  caption,
  children,
  className,
  stacked,
  stickyHead,
}: {
  /** Accessible name of the scrollable region. Required so keyboard users can scroll it. */
  label: string;
  /** Visually hidden caption describing the table. */
  caption?: string;
  children: ReactNode;
  className?: string;
  /** Below `--container-cards` of width the rows become cards and each `Td label` names its column. */
  stacked?: boolean;
  /** For a long list: the header stays at the top of the window while the page scrolls, when the table is not wider than its place. */
  stickyHead?: boolean;
}) {
  return (
    // The region is focusable on purpose: a wide table scrolls horizontally on phones.
    // `relative` makes the region the containing block of the sr-only spans in cells: without it
    // they sit outside the scroll area and widen the whole page on phones.
    <div
      role="region"
      aria-label={label}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      data-stacked={stacked ? "" : undefined}
      className="group/table relative overflow-x-auto @container data-fits:overflow-visible"
    >
      {stickyHead ? <TableFits /> : null}
      <table
        className={cn(
          "w-full border-collapse text-sm",
          // The browser stops a focused link below the head that stays at the top, and not under it.
          "group-data-fits/table:[&_tbody_:is(a,button,input,select)]:scroll-mt-14",
          "group-data-stacked/table:@max-cards:block",
          className,
        )}
      >
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        {children}
      </table>
    </div>
  );
}

export function THead({ className, ...props }: ComponentPropsWithoutRef<"thead">) {
  // In stacked mode the headers stay in the DOM (screen readers) but are not drawn.
  return (
    <thead {...props} className={cn("group-data-stacked/table:@max-cards:sr-only", className)} />
  );
}

export function TBody({ className, ...props }: ComponentPropsWithoutRef<"tbody">) {
  return (
    <tbody
      {...props}
      className={cn(
        "[&>tr:last-child>td]:border-b-0",
        "group-data-stacked/table:@max-cards:block",
        className,
      )}
    />
  );
}

/** `highlight`: the selected row, the only one that is tinted. `error`: a red bar at its start; the badge says why. */
export type RowTone = "default" | "highlight" | "error";

export function Tr({
  tone = "default",
  className,
  ...props
}: ComponentPropsWithoutRef<"tr"> & { tone?: RowTone }) {
  return (
    <tr
      {...props}
      className={cn(
        // Its own ground: a table without a card stands on the page, where the background of the website moves.
        "bg-surface",
        tone === "highlight" && "[&>td]:bg-orange-light",
        tone === "error" &&
          // In the first cell: on the row itself a ::before becomes one more cell and moves the others.
          "[&>td:first-child]:relative [&>td:first-child]:before:absolute [&>td:first-child]:before:inset-y-0 [&>td:first-child]:before:start-0 [&>td:first-child]:before:w-[3px] [&>td:first-child]:before:bg-danger",
        "group-data-stacked/table:@max-cards:mb-3 group-data-stacked/table:@max-cards:block group-data-stacked/table:@max-cards:overflow-hidden group-data-stacked/table:@max-cards:rounded-md group-data-stacked/table:@max-cards:border group-data-stacked/table:@max-cards:border-line",
        className,
      )}
    />
  );
}

export function Th({
  alignEnd,
  className,
  ...props
}: ComponentPropsWithoutRef<"th"> & { alignEnd?: boolean }) {
  return (
    <th
      scope="col"
      {...props}
      className={cn(
        "border-b border-line bg-fill-subtle px-cell-x py-2.5 text-2xs font-semibold whitespace-nowrap text-muted group-data-fits/table:sticky group-data-fits/table:top-(--top-bar,0px) group-data-fits/table:z-10",
        alignEnd ? "text-end" : "text-start",
        className,
      )}
    />
  );
}

export function Td({
  alignEnd,
  label,
  className,
  children,
  ...props
}: ComponentPropsWithoutRef<"td"> & {
  alignEnd?: boolean;
  /** Column name, shown only in the cards of a stacked table (the real header is hidden there). */
  label?: string;
}) {
  return (
    <td
      {...props}
      className={cn(
        "h-11 border-b border-row-line px-cell-x py-cell align-middle",
        alignEnd ? "text-end" : "text-start",
        "group-data-stacked/table:@max-cards:flex group-data-stacked/table:@max-cards:h-auto group-data-stacked/table:@max-cards:py-3 group-data-stacked/table:@max-cards:items-center group-data-stacked/table:@max-cards:justify-between group-data-stacked/table:@max-cards:gap-3 group-data-stacked/table:@max-cards:text-end",
        className,
      )}
    >
      {label ? (
        // aria-hidden: the hidden header already names the column for assistive technology.
        <span aria-hidden="true" className="text-2xs font-semibold text-muted @cards:hidden">
          {label}
        </span>
      ) : null}
      {children}
    </td>
  );
}
