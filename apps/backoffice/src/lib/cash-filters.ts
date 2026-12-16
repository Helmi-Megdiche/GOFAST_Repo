import type { components, paths } from "@fastgo/contract";

// GH-234 C4 FIN-06: the filters of A22 live in the address (status repeated, late, the session open in the side panel, and the cursors of
// the pages already seen, in order). This file is pure: it reads the address, writes it back, and builds the query of GET /v1/cash-sessions.

export type CashStatus = components["schemas"]["CashSessionStatus"];

const STATUS_RECORD: Record<CashStatus, true> = {
  open: true,
  declared: true,
  counted: true,
  gapPending: true,
  escalated: true,
  closed: true,
};
/** Every state of the contract, in the order of the life of a session. A new state in the contract fails the typecheck above. */
export const CASH_STATUSES = Object.keys(STATUS_RECORD) as CashStatus[];

export type CashFilters = {
  status: CashStatus[];
  /** R304, R706: only the `open` or `declared` sessions past their handover time. */
  late: boolean;
  /** The session shown in the side panel. */
  selected: string | null;
  /** The cursors of the pages already walked; the last one is the page shown. Empty is the first page. */
  cursors: string[];
};

export type CashQuery = NonNullable<paths["/v1/cash-sessions"]["get"]["parameters"]["query"]>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseCashFilters(params: URLSearchParams): CashFilters {
  const wanted = new Set(params.getAll("status"));
  const selected = params.get("caisse");
  return {
    status: CASH_STATUSES.filter((s) => wanted.has(s)),
    late: params.get("late") === "true",
    selected: selected !== null && UUID.test(selected) ? selected : null,
    cursors: params.getAll("cursor").filter((c) => c !== ""),
  };
}

/** The query of GET /v1/cash-sessions. */
export function filtersToApiQuery(f: CashFilters): CashQuery {
  const query: CashQuery = {};
  if (f.status.length > 0) query.status = f.status;
  if (f.late) query.late = true;
  const cursor = f.cursors.at(-1);
  if (cursor) query.cursor = cursor;
  return query;
}

/** The address, without the "?". */
export function filtersToSearch(f: CashFilters): string {
  const params = new URLSearchParams();
  for (const s of f.status) params.append("status", s);
  if (f.late) params.set("late", "true");
  if (f.selected) params.set("caisse", f.selected);
  for (const c of f.cursors) params.append("cursor", c);
  return params.toString();
}

/** A change of filter goes back to the first page and closes the panel (the session may not be in the new list). */
function withFilters(f: CashFilters, change: Partial<Pick<CashFilters, "status" | "late">>) {
  return { ...f, ...change, selected: null, cursors: [] };
}

export function toggleStatus(f: CashFilters, status: CashStatus): CashFilters {
  const set = new Set(f.status);
  if (set.has(status)) set.delete(status);
  else set.add(status);
  return withFilters(f, { status: CASH_STATUSES.filter((s) => set.has(s)) });
}

export const toggleLate = (f: CashFilters): CashFilters => withFilters(f, { late: !f.late });
export const clearFilters = (f: CashFilters): CashFilters =>
  withFilters(f, { status: [], late: false });
export const select = (f: CashFilters, id: string | null): CashFilters => ({ ...f, selected: id });

export const goNext = (f: CashFilters, nextCursor: string): CashFilters => ({
  ...f,
  selected: null,
  cursors: [...f.cursors, nextCursor],
});
export const goPrevious = (f: CashFilters): CashFilters => ({
  ...f,
  selected: null,
  cursors: f.cursors.slice(0, -1),
});
