import { formatDate } from "@fastgo/i18n/format";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { code, money, noon, seller, type DocumentModel } from "../invoices/documents/model.ts";
import type { CodPayoutOut } from "./cod-payouts.service.ts";

// MER7 (PRO-04, R707, P05): the statement of one COD payout, as plain data for the PDF. Amounts are copied from the stored payout; the one sum
// made here is the net of a line (collected - fee). It is a statement, not an invoice (R708).

const catalogs = { fr, en, ar } as const;

export function codPayoutModel(payout: CodPayoutOut, lang: DocumentModel["lang"]): DocumentModel {
  const c = catalogs[lang];
  const p = c.apiPdf.codPayout;
  const day = (value: string) => ({ text: formatDate(noon(value), lang) });
  const blank = { text: "" };
  return {
    lang,
    fileName: `cod-${payout.payout_on}.pdf`,
    documentDate: new Date(payout.prepared_at),
    title: p.title,
    number: { label: p.payoutOn, value: day(payout.payout_on) },
    date: {
      label: p.week,
      value: {
        text: p.period
          .replace("{from}", day(payout.period_from).text)
          .replace("{to}", day(payout.period_to).text),
      },
    },
    seller: { ...seller(lang), label: p.issuer },
    buyer: { label: p.merchant, lines: [{ text: payout.company_name }], taxId: null },
    extra: [],
    table: {
      headers: [p.columns.parcel, p.columns.delivered, p.columns.cod, p.columns.fee, p.columns.net],
      rows: [
        ...payout.lines.map((l) => [
          // The name is there only when the merchant reads (the repo gives it to nobody else).
          [code(l.tracking_number), ...(l.recipient_name ? [{ text: l.recipient_name }] : [])],
          [{ text: formatDate(l.delivered_at, lang) }],
          [money(l.collected_millimes, lang)],
          [money(l.fee_millimes, lang)],
          [money(l.collected_millimes - l.fee_millimes, lang)],
        ]),
        ...payout.deductions.map((d) => [
          [code(d.invoice_number), { text: p.overdue }],
          [day(d.due_on), { text: p.dueOn }],
          [blank],
          [blank],
          [money(-d.amount_millimes, lang)],
        ]),
      ],
    },
    totals: [
      { label: p.totals.collected, value: money(payout.collected_millimes, lang) },
      { label: p.totals.fees, value: money(-payout.fees_millimes, lang) },
      { label: p.totals.deducted, value: money(-payout.deducted_millimes, lang) },
      { label: p.totals.net, value: money(payout.net_millimes, lang) },
    ],
    // At most two: the page has two columns.
    settlement: [
      {
        label: p.statusLabel,
        value: {
          text: p.status[payout.status].replace(
            "{date}",
            payout.transferred_on ? day(payout.transferred_on).text : "",
          ),
        },
      },
      ...(payout.transfer_reference
        ? [{ label: p.reference, value: code(payout.transfer_reference) }]
        : []),
    ],
    ttn: null,
    footer: c.placeholders.legalMentions,
  };
}
