import type { Locale } from "@fastgo/i18n/locales";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { maskPhone } from "@fastgo/domain";

// PRO-06 (P09): what the parcel labels say, as plain data: one label per printable parcel. No amount (the contract).
// `render.ts` draws the result.

const catalogs = { fr, en, ar } as const;

/** The page size: A6 on any printer, or 100 × 150 mm on a label printer. The content is the same. */
export type LabelFormat = "a6" | "thermal";

/** An order as stored, with its parcels by number. */
export type LabelOrder = {
  id: string;
  createdAt: Date;
  recipient: string | null;
  phone: string | null;
  address: string | null;
  landmark: string | null;
  city: Record<Locale, string> | null;
  parcels: { id: string; barcode: string | null; status: string }[];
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

/**
 * The parcels not canceled, each with its "n / total" among them (null when there is only one). The labels and the order slip count alike.
 */
export function liveParcels<P extends { status: string }>(
  parcels: readonly P[],
  template: string,
): { parcel: P; count: string | null }[] {
  const live = parcels.filter((p) => p.status !== "canceled");
  return live.map((parcel, i) => ({
    parcel,
    count:
      live.length > 1
        ? template.replace("{index}", String(i + 1)).replace("{total}", String(live.length))
        : null,
  }));
}

/** Which parcels get a label: by default the ones still to be picked up; `parcelId` keeps that one only. */
export type LabelChoice = { printable?: (status: string) => boolean; parcelId?: string };

export function labelsModel(
  orders: readonly LabelOrder[],
  lang: Locale,
  { printable = (status) => status === "to_collect", parcelId }: LabelChoice = {},
): LabelsModel {
  const c = catalogs[lang].apiPdf.label;
  const labels = orders.flatMap((order) =>
    liveParcels(order.parcels, c.parcel).flatMap(({ parcel, count }): Label[] =>
      !printable(parcel.status) || !parcel.barcode || (parcelId && parcel.id !== parcelId)
        ? []
        : [
            {
              name: order.recipient || null,
              phone: (order.phone && maskPhone(order.phone)) || null,
              address: order.address || null,
              landmark: order.landmark || null,
              city: order.city?.[lang] || null,
              barcode: parcel.barcode,
              count,
            },
          ],
    ),
  );
  return {
    lang,
    title: c.title,
    recipient: c.recipient,
    documentDate: new Date(Math.max(0, ...orders.map((o) => o.createdAt.getTime()))),
    labels,
  };
}
