import { isValidTrackingCode, normalizeTrackingCode, type ServiceCode } from "@fastgo/domain";
import type { OrderStatus } from "./states";

/**
 * The paging of the client's order list (C02), as one pure function: the mock and the api adapter
 * both feed it rows and get the same page (same filters, search, months and counts).
 */

/**
 * Chips of C02: "en cours", "livrées", "échecs et retours". A canceled order shows under "all" only.
 * `deliveryFailed` (R503, merchant only) is about the parcels, not the order's state.
 */
export type OrderFilter = "all" | "inProgress" | "delivered" | "failed" | "deliveryFailed";

export const IN_PROGRESS: readonly OrderStatus[] = [
  "received",
  "confirmed",
  "assigned",
  "picked_up",
  "in_transit",
];
type StatusFilter = Exclude<OrderFilter, "all" | "deliveryFailed">;
const FILTER_STATES: Record<StatusFilter, readonly OrderStatus[]> = {
  inProgress: IN_PROGRESS,
  delivered: ["delivered"],
  failed: ["pickup_failed", "partially_delivered", "returned", "lost"],
};

export const ORDERS_PAGE_SIZE = 10;

export type OrderRow = {
  code: string;
  recipientName: string;
  service: ServiceCode;
  status: OrderStatus;
  createdAt: string;
  totalMillimes: number;
  /** Cash on delivery of every parcel; 0 when there is none. */
  codTotalMillimes: number;
  /** R208: a new price waits for the merchant's answer; absent otherwise. */
  priceToAnswer?: boolean;
  /** R503: a parcel's delivery failed and waits for a decision; absent otherwise. */
  deliveryFailed?: true;
  /** R501: how many parcels go back to the sender, once nothing is left to deliver; 0 or absent otherwise. */
  returning?: number;
  /** APP-05: the estimated arrival, for the Android app's list. */
  etaUtc?: string | null;
  /** SUI-01, R503: the start of the window that `etaUtc` ends; absent or null when it is no window. */
  etaFromUtc?: string | null;
};

export type ListOptions = {
  /** Ask the source again; the api adapter otherwise keeps the list it read. */
  fresh?: boolean;
  /** Read one period only (`periodOf`), not every order: a merchant can have thousands. */
  bounded?: boolean;
  /** Rows a page; ORDERS_PAGE_SIZE by default. */
  pageSize?: number;
  /**
   * The Android app's list (AC12): "En cours" is every order not over, as its home, so a failed
   * pickup stays in it (RV-14), and the API's rows carry the estimated arrival.
   */
  forApp?: boolean;
};

export type OrdersQuery = {
  filter: OrderFilter;
  /** "YYYY-MM" in Africa/Tunis, or null for every month. */
  month: string | null;
  /** Search text: part of the tracking code or of the recipient's name. */
  q: string;
  /** 1-based. */
  page: number;
};

export type OrdersPage = {
  rows: OrderRow[];
  /** Orders matching the filter, month and search (every page). */
  total: number;
  /** Orders of the account, whatever the filter. */
  accountTotal: number;
  /** Null when the rows read cannot tell (the `deliveryFailed` read holds those orders only). */
  inProgressCount: number | null;
  /** Months with at least one order, newest first, "YYYY-MM". */
  months: string[];
  page: number;
  pages: number;
};

const tunisMonth = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Tunis",
  year: "numeric",
  month: "2-digit",
});

/** The month of an instant in Africa/Tunis, "YYYY-MM". */
export function monthOf(isoUtc: string): string {
  const parts = tunisMonth.formatToParts(new Date(isoUtc));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}`;
}

const tunisDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Tunis",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Today's date (YYYY-MM-DD) in Africa/Tunis: the ceiling of a date field. */
export const todayTunis = (at: number): string => tunisDay.format(at);

const utcDate = (year: number, month: number, day: number) =>
  new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);

const PERIOD_DAYS = 30;

export type Period = {
  /** `from` and `to` of GET /v1/orders: Tunis days, both included. */
  from: string;
  to: string;
  /** The API's days are wider than the period: this says which rows belong to it. */
  includes: (createdAtUtc: string) => boolean;
};

/**
 * The orders of a month ("YYYY-MM"), or of the last 30 days when null, in Africa/Tunis (UTC+1). A
 * Tunis day starts at 23:00 UTC the day before, so `from` is one day earlier than the period.
 */
export function periodOf(month: string | null, now: Date): Period {
  if (month) {
    const [year, number] = month.split("-").map(Number) as [number, number];
    return {
      from: utcDate(year, number - 1, 0),
      to: utcDate(year, number, 0),
      includes: (createdAt) => monthOf(createdAt) === month,
    };
  }
  const to = tunisDay.format(now);
  const [year, number, day] = to.split("-").map(Number) as [number, number, number];
  const first = utcDate(year, number - 1, day - (PERIOD_DAYS - 1));
  return {
    from: utcDate(year, number - 1, day - PERIOD_DAYS),
    to,
    includes: (createdAt) => tunisDay.format(new Date(createdAt)) >= first,
  };
}

/** The months a bounded list offers: the current one and those before, newest first. */
export function recentMonths(now: Date, count = 24): string[] {
  const [year, number] = monthOf(now.toISOString()).split("-").map(Number) as [number, number];
  return Array.from({ length: count }, (_, i) => utcDate(year, number - 1 - i, 1).slice(0, 7));
}

/**
 * The full tracking number a search text is, or null when it is only part of one or a name. Spaces
 * and dashes do not count, as in the search of the rows (`plain`): "fg 5a1c0002" is FG-5A1C-0002.
 */
export function trackingSearched(q: string): string | null {
  const code = q.replace(/[\s-]+/g, "").replace(/^(..)(.{4})(.{4})$/, "$1-$2-$3");
  return isValidTrackingCode(code) ? normalizeTrackingCode(code) : null;
}

/** Lower case, no accents, no spaces or dashes: "fg-5a1c 0002" finds FG-5A1C-0002. */
const plain = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[\s-]+/g, "");

/**
 * `all` is every order of the account (or of the period read), newest first. `found` is the order of
 * a searched tracking number that `all` does not hold: it passes the month, not the status chip.
 */
export function buildOrdersPage(
  all: OrderRow[],
  query: OrdersQuery,
  {
    pageSize = ORDERS_PAGE_SIZE,
    found,
    forApp = false,
  }: { pageSize?: number; found?: OrderRow; forApp?: boolean } = {},
): OrdersPage {
  const needle = plain(query.q);
  const open: readonly OrderStatus[] = forApp ? [...IN_PROGRESS, "pickup_failed"] : IN_PROGRESS;
  const states = { ...FILTER_STATES, inProgress: open };
  const failedOnly = query.filter === "deliveryFailed";
  const inFilter = (row: OrderRow) => {
    if (query.filter === "all") return true;
    // The flag, not the source's word for it (RV-32): a lost server filter shows no other order.
    if (query.filter === "deliveryFailed") return row.deliveryFailed === true;
    // SUI-02: a failed delivery is one of the "échecs", whatever the order's state says.
    if (query.filter === "failed" && row.deliveryFailed) return true;
    return states[query.filter].includes(row.status);
  };
  const matching = all.filter(
    (row) =>
      inFilter(row) &&
      (!query.month || monthOf(row.createdAt) === query.month) &&
      (!needle || plain(row.code).includes(needle) || plain(row.recipientName).includes(needle)),
  );
  if (found && inFilter(found)) matching.push(found);
  const pages = Math.max(1, Math.ceil(matching.length / pageSize));
  const page = Math.min(Math.max(1, query.page), pages);
  return {
    rows: matching.slice((page - 1) * pageSize, page * pageSize),
    total: matching.length,
    accountTotal: all.length,
    inProgressCount: failedOnly ? null : all.filter((row) => open.includes(row.status)).length,
    months: [...new Set(all.map((row) => monthOf(row.createdAt)))],
    page,
    pages,
  };
}
