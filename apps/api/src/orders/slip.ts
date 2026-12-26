import { formatKg, formatPhone } from "@fastgo/domain";
import { formatDate } from "@fastgo/i18n/format";
import type { Locale } from "@fastgo/i18n/locales";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import {
  code,
  money,
  surchargeText,
  type DocumentModel,
  type Value,
} from "../invoices/documents/model.ts";
import { liveParcels } from "../merchants/labels/model.ts";
import type { OrderDetailOut } from "./orders.service.ts";

// CMD-06 (CLX1): the order slip as plain data, drawn by invoices/documents/render.ts. Everything is read from the order as it is now.
// PROVISIONAL (the cahier gives no layout): laid out like the invoice.

const catalogs = { fr, en, ar } as const;

/** R105: what was erased with the account is null, and left out. */
const party = (label: string, who: OrderDetailOut["sender"]): DocumentModel["seller"] => ({
  label,
  lines: [
    ...(who.name ? [{ text: who.name }] : []),
    ...(who.phone ? [code(formatPhone(who.phone))] : []),
    ...(who.address ? [{ text: who.address }] : []),
    ...(who.city ? [{ text: who.city }] : []),
  ],
  taxId: null,
});

export function slipModel(order: OrderDetailOut, lang: Locale): DocumentModel {
  const c = catalogs[lang];
  const s = c.apiPdf.slip;
  const field = (label: string, value: Value) => ({ label, value });
  const text = (value: string): Value => ({ text: value });
  const window = ({ start_at: start, end_at: end }: OrderDetailOut["pickup_slot"]): Value =>
    text(
      s.pickupWindow
        .replace("{day}", formatDate(start, lang))
        .replace("{from}", formatDate(start, lang, "time"))
        .replace("{to}", formatDate(end, lang, "time")),
    );
  const amount = (millimes: number | null): Value =>
    millimes === null ? text(c.placeholders.price) : money(millimes, lang);
  const surcharges = order.surcharges ?? [];
  const types = [...new Set(order.parcels.map((p) => c.services.parcelTypes[p.type]))];
  const barcodes = liveParcels(order.parcels, c.apiPdf.label.parcel).flatMap(({ parcel, count }) =>
    parcel.barcode ? [{ caption: count, code: parcel.barcode }] : [],
  );
  const grams = order.parcels.reduce((sum, p) => sum + p.weight_declared_g, 0);
  return {
    lang,
    fileName: `${order.tracking_number}.pdf`,
    documentDate: new Date(order.created_at),
    title: s.title,
    number: field(s.number, code(order.tracking_number)),
    date: field(s.date, text(formatDate(order.created_at, lang))),
    seller: party(s.sender, order.sender),
    buyer: party(c.apiPdf.label.recipient, order.recipient),
    extra: [
      field(s.offer, text(c.offers[order.service].name)),
      field(s.state, text(c.orders.status[order.status])),
      field(s.pickup, window(order.pickup_slot)),
      // CMD-06: the delivery window of a scheduled order.
      ...(order.delivery_slot ? [field(s.delivery, window(order.delivery_slot))] : []),
      field(s.payment, text(c.order.review.payments[order.payment_mode].title)),
      field(s.parcelCount, code(String(order.parcels.length))),
      // All parcels of an order have one type (OrderCreate); the list is only what the data says.
      ...types.map((type) => field(s.parcelType, text(type))),
      field(
        s.weight,
        // Not marked ltr: in Arabic the unit follows the number from right to left.
        text(s.weightKg.replace("{kg}", formatKg(grams, lang))),
      ),
      field(s.fragile, text(order.fragile ? s.yes : s.no)),
    ],
    table: {
      headers: [c.apiPdf.columns.service, c.apiPdf.columns.amount],
      // R204: every line, the one with no price as its placeholder. R207: the surcharge line by name, when the order has the names.
      rows: order.lines.flatMap((line) => {
        const row = (label: string, millimes: number | null) => [[text(label)], [amount(millimes)]];
        return line.kind === "surcharge" && surcharges.length > 0
          ? surcharges.map((x) => row(surchargeText(x.code, lang), x.millimes))
          : [row(c.orders.detail.priceLines[line.kind], line.millimes)];
      }),
    },
    totals: [field(c.apiPdf.totals.total, money(order.total_millimes, lang))],
    // R708: the cash on delivery is the recipient's payment for the goods, never part of the total.
    settlement:
      order.cod_total_millimes > 0 ? [field(s.cod, money(order.cod_total_millimes, lang))] : [],
    compact: true,
    // LIV-05 BO-08: what the driver and the depot scan.
    ...(barcodes.length > 0 ? { barcodes: { title: s.barcodes, items: barcodes } } : {}),
    ttn: null,
    footer: s.notInvoice,
  };
}
