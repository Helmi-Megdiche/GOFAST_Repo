import { formatDate, formatMillimes, formatMonth } from "@fastgo/i18n/format";
import type { Locale } from "@fastgo/i18n/locales";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";
import type { InvoiceDetailOut } from "../invoices.service.ts";

// INV7 (ESP-05): what the invoice, the payment receipt and the credit note say, as plain data. Amounts, VAT and stamp are copied from what is
// stored, never computed (R602); a value GOFAST has not given prints as its placeholder. `render.ts` draws the result.

const catalogs = { fr, en, ar } as const;

/** `ltr`: a number, amount or code, read left to right in every language. */
export type Value = { text: string; ltr?: boolean };
/** `strong`: the total that counts, when it is not the last line. */
export type Field = { label: string; value: Value; strong?: boolean };
type Party = { label: string; lines: Value[]; taxId: Field | null };

export type DocumentModel = {
  lang: Locale;
  fileName: string;
  /** The day the document is about: the PDF's own dates, so the same data gives the same file. */
  documentDate: Date;
  title: string;
  number: Field;
  date: Field;
  seller: Party;
  buyer: Party;
  extra: Field[];
  /** A cell is one or more lines. The last column is the end one (amounts). */
  table: { headers: string[]; rows: Value[][][] };
  totals: Field[];
  settlement: Field[];
  /** GES-10: labelled values after the table, two to a line, over as many pages as needed. */
  details?: Field[];
  /** Tighter spacing, for a long document that must hold on one page (the order slip: nine price lines, its surcharges by name). */
  compact?: boolean;
  ttn: { text: string; reference: Field | null; qr: string | null; qrLabel?: string } | null;
  /** The Code 128 of each parcel, on the order slip only. */
  barcodes?: { title: string; items: { caption: string | null; code: string }[] };
  footer: string;
};

export type PaymentRow = {
  /** A day in Africa/Tunis, `YYYY-MM-DD`. */
  paid_on: string;
  method: "cash" | "transfer" | "check" | "codOffset";
  reference: string | null;
  amount_millimes: number;
  canceled_at: Date | string | null;
};

export type CreditNoteRow = {
  number: string;
  issued_at: string;
  total_millimes: number;
  el_fatoora?: InvoiceDetailOut["el_fatoora"];
};

export const code = (text: string): Value => ({ text, ltr: true });
export const money = (millimes: number, lang: Locale): Value =>
  code(formatMillimes(millimes, lang));
/** Noon keeps a calendar day the same day in Africa/Tunis. */
export const noon = (day: string): Date => new Date(`${day}T12:00:00Z`);

/** R207: what one surcharge is called on the slip and on the invoice. */
export const surchargeText = (code: "night" | "rain" | "demand", lang: Locale): string => {
  const { lines, surchargeNames } = catalogs[lang].order.price;
  return lines.namedSurcharge.replace("{name}", surchargeNames[code]);
};

export const seller = (lang: Locale): Party => {
  const c = catalogs[lang];
  return {
    label: c.apiPdf.seller,
    lines: [{ text: c.apiPdf.sellerName }, { text: c.placeholders.address }],
    taxId: { label: c.apiPdf.taxId, value: { text: c.placeholders.taxId } },
  };
};

/** The buyer as written on the invoice at issue (R602). */
const buyer = (invoice: InvoiceDetailOut, lang: Locale): Party => {
  const c = catalogs[lang];
  const { name, address, tax_number: tax } = invoice.buyer;
  return {
    label: c.apiPdf.buyer,
    lines: [{ text: name }, ...(address ? [{ text: address }] : [])],
    taxId: tax ? { label: c.apiPdf.taxId, value: code(tax) } : null,
  };
};

const settlement = (invoice: InvoiceDetailOut, lang: Locale): Field => {
  const c = catalogs[lang];
  return { label: c.apiPdf.statusLabel, value: { text: c.apiPdf.status[invoice.status] } };
};

/** `sentences` is the document's own (an invoice or a credit note); the identifier and the QR are labelled alike. */
const ttn = (
  fatoora: InvoiceDetailOut["el_fatoora"],
  sentences: { registered: string; queued: string; rejected: string },
  lang: Locale,
): DocumentModel["ttn"] => {
  const t = catalogs[lang].apiPdf.ttn;
  const {
    status,
    ttn_reference: reference,
    qr_payload: qr,
  } = fatoora ?? { status: "notSent" as const };
  if (status === "notSent") return null;
  if (status !== "accepted") return { text: sentences[status], reference: null, qr: null };
  return {
    text: sentences.registered,
    reference: reference ? { label: t.id, value: code(reference) } : null,
    qr,
    qrLabel: t.qr,
  };
};

/** `creditNotes`: the issued ones of the invoice, oldest first. */
export function invoiceModel(
  invoice: InvoiceDetailOut,
  lang: Locale,
  creditNotes: readonly Pick<CreditNoteRow, "number" | "issued_at" | "total_millimes">[] = [],
): DocumentModel {
  const c = catalogs[lang];
  const p = c.apiPdf;
  const optional = (millimes: number | null, placeholder: string): Value =>
    millimes === null ? { text: placeholder } : money(millimes, lang);
  const label = (line: InvoiceDetailOut["lines"][number]): string => {
    if (line.kind === "cancelFee") return p.lines.cancelFee;
    if (line.kind === "travelFee") return p.lines.travelFee;
    if (line.kind === "retryFee") return p.lines.retryFee;
    if (line.kind === "returnFee")
      return p.lines.returnFee.replace("{index}", String(line.parcel_index ?? 1));
    return p.lines.freight.replace("{service}", p.service[line.service]);
  };
  // FIN-02 R602: what a monthly invoice adds, stored at issue. An invoice of one order has neither.
  const monthly: Field[] = [];
  const { period, due_on: dueOn } = invoice;
  if (period)
    monthly.push({
      label: c.invoices.detail.period,
      value: { text: formatMonth(period, lang) },
    });
  if (dueOn)
    monthly.push({
      label: c.invoices.detail.dueOn,
      value: { text: formatDate(noon(dueOn), lang) },
    });
  return {
    lang,
    fileName: `${invoice.number}.pdf`,
    documentDate: new Date(invoice.issued_at),
    title: p.title.invoice,
    number: { label: p.number, value: code(invoice.number) },
    date: { label: p.date, value: { text: formatDate(invoice.issued_at, lang) } },
    seller: seller(lang),
    buyer: buyer(invoice, lang),
    extra: monthly,
    table: {
      headers: [p.columns.service, p.columns.amount],
      // CMD-10: a discounted line prints its price before the discount, then the discount; R207: its surcharges by name come out of it
      // the same way. The totals are the stored ones.
      rows: invoice.lines.flatMap((l) => {
        const discount = l.discount_millimes ?? 0;
        const surcharges = l.surcharges ?? [];
        const own = surcharges.reduce((rest, s) => rest - s.millimes, l.net_millimes + discount);
        const row = (text: string, millimes: number) => [
          [{ text }, code(l.tracking_number)],
          [money(millimes, lang)],
        ];
        return [
          row(label(l), own),
          ...surcharges.map((s) => row(surchargeText(s.code, lang), s.millimes)),
          ...(discount > 0 ? [row(p.lines.discount, -discount)] : []),
        ];
      }),
    },
    totals: [
      { label: p.totals.subtotal, value: money(invoice.net_millimes, lang) },
      { label: p.totals.vat, value: optional(invoice.vat_millimes, c.placeholders.vat) },
      { label: p.totals.stamp, value: optional(invoice.stamp_millimes, c.placeholders.stamp) },
      { label: p.totals.total, value: money(invoice.total_millimes, lang), strong: true },
      ...creditNotes.map((note) => ({
        label: p.totals.creditNote
          .replace("{number}", note.number)
          .replace("{date}", formatDate(note.issued_at, lang)),
        value: money(-note.total_millimes, lang),
      })),
    ],
    settlement: [
      settlement(invoice, lang),
      { label: p.totals.due, value: money(invoice.due_millimes, lang) },
    ],
    ttn: ttn(invoice.el_fatoora, p.ttn, lang),
    footer: c.placeholders.legalMentions,
  };
}

/** R608: the payments of one invoice that still count; a canceled one is not on the receipt. No number of its own (the invoice's). */
export function receiptModel(
  invoice: InvoiceDetailOut,
  payments: PaymentRow[],
  lang: Locale,
): DocumentModel {
  const c = catalogs[lang];
  const p = c.apiPdf;
  const valid = payments.filter((x) => x.canceled_at === null);
  const last = valid
    .map((x) => x.paid_on)
    .sort()
    .at(-1);
  return {
    lang,
    fileName: `receipt-${invoice.number}.pdf`,
    documentDate: last ? noon(last) : new Date(invoice.issued_at),
    title: p.title.receipt,
    number: { label: p.title.invoice, value: code(invoice.number) },
    // The day of the invoice, named as such: the receipt has no date of its own (contract, PROVISIONAL INV7).
    date: { label: p.creditNote.invoiceDate, value: { text: formatDate(invoice.issued_at, lang) } },
    seller: seller(lang),
    buyer: buyer(invoice, lang),
    extra: [],
    table: {
      headers: [p.columns.day, p.columns.method, p.columns.reference, p.columns.amount],
      rows: valid.map((x) => [
        [{ text: formatDate(noon(x.paid_on), lang) }],
        [{ text: p.method[x.method] }],
        // The cash a driver collected has no reference.
        [x.reference === null ? { text: p.noReference } : code(x.reference)],
        [money(x.amount_millimes, lang)],
      ]),
    },
    totals: [
      {
        label: p.totals.paid,
        value: money(
          valid.reduce((sum, x) => sum + x.amount_millimes, 0),
          lang,
        ),
      },
      { label: p.totals.due, value: money(invoice.due_millimes, lang) },
    ],
    settlement: [settlement(invoice, lang)],
    ttn: null,
    footer: c.placeholders.legalMentions,
  };
}

/** R603: an issued credit note. Its reason is staff text and is not a field here. */
export function creditNoteModel(
  note: CreditNoteRow,
  invoice: InvoiceDetailOut,
  lang: Locale,
): DocumentModel {
  const c = catalogs[lang];
  const p = c.apiPdf;
  return {
    lang,
    fileName: `${note.number}.pdf`,
    documentDate: new Date(note.issued_at),
    title: p.title.creditNote,
    number: { label: p.number, value: code(note.number) },
    date: { label: p.date, value: { text: formatDate(note.issued_at, lang) } },
    seller: seller(lang),
    buyer: buyer(invoice, lang),
    extra: [
      { label: p.creditNote.invoice, value: code(invoice.number) },
      { label: p.creditNote.invoiceDate, value: { text: formatDate(invoice.issued_at, lang) } },
    ],
    table: { headers: [], rows: [] },
    totals: [{ label: p.totals.credited, value: money(note.total_millimes, lang) }],
    settlement: [],
    ttn: ttn(note.el_fatoora, p.creditNote, lang),
    footer: c.placeholders.legalMentions,
  };
}
