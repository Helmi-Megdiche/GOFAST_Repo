import { csvFile } from "@fastgo/domain";
import { DISPLAY_TIME_ZONE, formatMillimes, type Locale } from "@fastgo/i18n";
import type { Order } from "./orders";
import { FILE_PREFIX } from "./file-name";

// BO-03: the CSV export of A02. Pure: Order[] and the labels of the current language in, text out. The file rules (separator, BOM,
// quoting, formula guard) are those of packages/domain `csvFile`.

/** The fields of an order the file reads: the columns of A02 that the Order schema carries. */
export type CsvOrder = Pick<
  Order,
  | "tracking_number"
  | "created_at"
  | "status"
  | "service"
  | "payment_mode"
  | "total_millimes"
  | "cod_total_millimes"
> & {
  sender: Pick<Order["sender"], "name">;
  departure: Pick<Order["departure"], "zone_name">;
  arrival: Pick<Order["arrival"], "zone_name">;
};

export const CSV_COLUMNS = [
  "tracking",
  "created",
  "status",
  "sender",
  "from",
  "to",
  "service",
  "payment",
  "totalMillimes",
  "total",
  "codMillimes",
  "cod",
] as const;
export type CsvColumn = (typeof CSV_COLUMNS)[number];

export type CsvLabels = {
  locale: Locale;
  headers: Record<CsvColumn, string>;
  status: (status: Order["status"]) => string;
  service: (service: Order["service"]) => string;
  payment: (mode: Order["payment_mode"]) => string;
  /** Shown when the sender's account is closed (name null), as on the screen. */
  closedName: string;
};

/** The parts of a UTC instant in Africa/Tunis, Latin digits, 24-hour clock. */
function tunisParts(at: Date): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: DISPLAY_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

/** YYYY-MM-DD HH:mm of a UTC instant in Africa/Tunis. */
export function tunisStamp(iso: string): string {
  const p = tunisParts(new Date(iso));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

export function ordersToCsv(orders: readonly CsvOrder[], labels: CsvLabels): string {
  const rows: (string | number)[][] = [CSV_COLUMNS.map((c) => labels.headers[c])];
  for (const o of orders) {
    rows.push([
      o.tracking_number,
      tunisStamp(o.created_at),
      labels.status(o.status),
      o.sender.name ?? labels.closedName,
      o.departure.zone_name,
      o.arrival.zone_name,
      labels.service(o.service),
      labels.payment(o.payment_mode),
      o.total_millimes,
      formatMillimes(o.total_millimes, labels.locale),
      o.cod_total_millimes,
      formatMillimes(o.cod_total_millimes, labels.locale),
    ]);
  }
  return csvFile(rows);
}

/** `apex-delivery-commandes-YYYY-MM-DD.csv`, the date being the Tunis one. */
export function csvFileName(now: Date): string {
  const p = tunisParts(now);
  return `${FILE_PREFIX}-commandes-${p.year}-${p.month}-${p.day}.csv`;
}
