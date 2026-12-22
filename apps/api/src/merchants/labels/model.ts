import type { Locale } from "@fastgo/i18n/locales";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { maskPhone } from "@fastgo/domain";

// PRO-06 (P09): what the parcel labels say, as plain data: one label per parcel still to be picked up. No amount (the contract).
// `render.ts` draws the result.

const catalogs = { fr, en, ar } as const;

/** An order as stored, with its parcels by number. */
export type LabelOrder = {
  id: string;
  createdAt: Date;
  recipient: string | null;
  phone: string | null;
  address: string | null;
  landmark: string | null;
  city: Record<Locale, string> | null;
  parcels: { barcode: string | null; status: string }[];
};

export type Label = {
  name: string | null;
  /** Middle digits hidden (P09). */
  phone: string | null;
  address: string | null;
  landmark: string | null;
  city: string | null;
  barcode: string;
  /** "n / total", only when the order has several parcels not canceled. */
  count: string | null;
};

export type LabelsModel = {
  lang: Locale;
  title: string;
  recipient: string;
  /** The PDF's own dates, so the same data gives the same file. */
  documentDate: Date;
  labels: Label[];
};

export function labelsModel(orders: readonly LabelOrder[], lang: Locale): LabelsModel {
  const c = catalogs[lang].apiPdf.label;
  const labels = orders.flatMap((order) => {
    const live = order.parcels.filter((p) => p.status !== "canceled");
    return live.flatMap((parcel, i): Label[] =>
      parcel.status !== "to_collect" || !parcel.barcode
        ? []
        : [
            {
              name: order.recipient || null,
              phone: (order.phone && maskPhone(order.phone)) || null,
              address: order.address || null,
              landmark: order.landmark || null,
              city: order.city?.[lang] || null,
              barcode: parcel.barcode,
              count:
                live.length > 1
                  ? c.parcel
                      .replace("{index}", String(i + 1))
                      .replace("{total}", String(live.length))
                  : null,
            },
          ],
    );
  });
  return {
    lang,
    title: c.title,
    recipient: c.recipient,
    documentDate: new Date(Math.max(0, ...orders.map((o) => o.createdAt.getTime()))),
    labels,
  };
}
