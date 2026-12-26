import type { Locale } from "@fastgo/i18n";
import { NetworkError } from "../api/errors";
import { listAccountOrders, parcelsOf } from "./account-orders";
import { mockDelay } from "./delay";
import { consumeFailNext } from "./mock-db";
import type { Session } from "./session";
import type { OrderStatus } from "./states";

/** MER8 (PRO-06, P09): what the label screen reads, its selection rules and the mock behind it. */

/** The orders not picked up yet (contract, getParcelLabels). */
export const NOT_PICKED_UP: OrderStatus[] = ["received", "confirmed", "assigned", "pickup_failed"];

/** PROVISIONAL (MER8): the contract takes 50 orders per call. */
export const MAX_ORDERS = 50;

/** The sizes the file comes in (contract, `format`): A6, or a thermal printer's 100 x 150 mm. */
export const LABEL_FORMATS = ["a6", "thermal"] as const;
export type LabelFormat = (typeof LABEL_FORMATS)[number];

/** Page sizes of the mock file, in PDF points. */
const PAGE_SIZE: Record<LabelFormat, string> = { a6: "298 420", thermal: "283.46 425.2" };

export type LabelOrder = {
  id: string;
  code: string;
  /** null once an account is closed (R105). */
  name: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  /** Parcels still to collect (`to_collect`): one label each. Never 0. */
  parcels: number;
  /** The barcode of the first of them, for the preview. */
  barcode: string;
};

export type PrintResult =
  | { status: "ok"; pdf: Blob }
  /** 409 noParcelToLabel: every selected parcel was picked up meanwhile. */
  | { status: "nothingToLabel" }
  /** 404: an order of the selection is gone. */
  | { status: "changed" };

/** An order with its parcels as the screen's row; null when none of them is left to label. */
export function labelOrder(
  order: Omit<LabelOrder, "parcels" | "barcode">,
  parcels: { status: string; barcode: string }[],
): LabelOrder | null {
  const left = parcels.filter((p) => p.status === "to_collect" && p.barcode);
  return left[0] ? { ...order, parcels: left.length, barcode: left[0].barcode } : null;
}

/**
 * The ids to print, in list order. `picked` null is the screen as it opens: everything, up to the
 * cap. An id that left the list is dropped.
 */
export function selection(orders: LabelOrder[], picked: ReadonlySet<string> | null): string[] {
  const ids = orders.map((o) => o.id);
  return (picked ? ids.filter((id) => picked.has(id)) : ids).slice(0, MAX_ORDERS);
}

/** One box ticked or unticked. A 51st order is refused. */
export function toggle(orders: LabelOrder[], picked: ReadonlySet<string> | null, id: string) {
  const next = new Set(selection(orders, picked));
  if (next.has(id)) next.delete(id);
  else if (next.size < MAX_ORDERS) next.add(id);
  return next;
}

/** "Tout sélectionner": all (up to the cap), or nothing when that is already the case. */
export function toggleAll(orders: LabelOrder[], picked: ReadonlySet<string> | null) {
  const all = selection(orders, null);
  return new Set(selection(orders, picked).length === all.length ? [] : all);
}

export const labelCount = (orders: LabelOrder[], ids: string[]) =>
  orders.reduce((sum, o) => (ids.includes(o.id) ? sum + o.parcels : sum), 0);

// ── Mock ────────────────────────────────────────────────────────────────────────────────────────

function mockRows(session: Session): LabelOrder[] {
  return listAccountOrders(session)
    .filter((order) => NOT_PICKED_UP.includes(order.status))
    .flatMap((order) => {
      const row = labelOrder(
        {
          // The mock has no order id: the tracking number stands for it.
          id: order.code,
          code: order.code,
          name: order.recipient.name,
          phone: order.recipient.phone,
          address: order.recipient.address,
          city: order.recipient.city,
        },
        parcelsOf(order.code),
      );
      return row ? [row] : [];
    });
}

export async function listLabelOrders(session: Session): Promise<LabelOrder[]> {
  await mockDelay();
  if (consumeFailNext("listOrders")) throw new NetworkError();
  return mockRows(session);
}

/** A valid one-page PDF that says it is an example: the real labels come from the API. */
export function examplePdf(format: LabelFormat): string {
  const text = "BT /F1 18 Tf 40 360 Td (EXEMPLE / SAMPLE) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_SIZE[format]}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(at).padStart(10, "0");
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((at) => `${at} 00000 n \n`).join("");
  return `${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

/** Mock of GET /v1/parcel-labels, with the API's refusals. `failNext:printLabels` cuts it. */
export async function printLabels(
  session: Session,
  orderIds: string[],
  _locale: Locale,
  format: LabelFormat,
): Promise<PrintResult> {
  await mockDelay();
  if (consumeFailNext("printLabels")) throw new NetworkError();
  const mine = listAccountOrders(session).map((o) => o.code);
  if (orderIds.some((id) => !mine.includes(id))) return { status: "changed" };
  if (!mockRows(session).some((row) => orderIds.includes(row.id)))
    return { status: "nothingToLabel" };
  return { status: "ok", pdf: new Blob([examplePdf(format)], { type: "application/pdf" }) };
}
