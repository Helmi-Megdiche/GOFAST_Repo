import { formatDate } from "@fastgo/i18n/format";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import {
  code,
  money,
  noon,
  seller,
  type DocumentModel,
  type Value,
} from "../../invoices/documents/model.ts";
import type { MerchantQuoteOut } from "./quotes.service.ts";

// GES-10 (YB3): the quote as the merchant receives it, as plain data for the PDF. Amounts are those stored. No total, and no line says whether
// the prices include tax: VAT and stamp are placeholders until GOFAST's accountant answers (reponses-gofast.md).

const catalogs = { fr, en, ar } as const;

export type ZoneNames = ReadonlyMap<string, Record<DocumentModel["lang"], string>>;

export function merchantQuoteModel(
  quote: MerchantQuoteOut,
  zones: ZoneNames,
  lang: DocumentModel["lang"],
): DocumentModel {
  const c = catalogs[lang];
  const p = c.apiPdf.merchantQuote;
  const day = (value: string) => ({ text: formatDate(value, lang) });
  const amount = (millimes: number | null): Value =>
    millimes === null ? { text: p.settingOfTheDay } : money(millimes, lang);
  const zone = ({ service, zone_id: id }: MerchantQuoteOut["prices"][number]): string => {
    if (id !== null) return zones.get(id)?.[lang] ?? id;
    // "Other" only when the same offer has a line of its own for some zone.
    return quote.prices.some((l) => l.service === service && l.zone_id !== null)
      ? p.everyOtherZone
      : p.allZones;
  };
  const { terms, fees } = quote;
  return {
    lang,
    fileName: `${quote.number}.pdf`,
    documentDate: new Date(quote.created_at),
    title: p.title,
    number: { label: p.number, value: code(quote.number) },
    date: { label: p.date, value: day(quote.created_at) },
    seller: { ...seller(lang), label: p.issuer },
    buyer: {
      label: p.merchant,
      lines: [{ text: quote.shop }, code(quote.phone), ...(quote.email ? [code(quote.email)] : [])],
      taxId: null,
    },
    extra: [],
    table: {
      headers: [p.columns.offer, p.columns.zone, p.columns.base, p.columns.packaging],
      rows: quote.prices.map((l) => [
        [{ text: c.offers[l.service].name }],
        [{ text: zone(l) }],
        [money(l.base_millimes, lang)],
        [
          l.packaging_millimes === null
            ? { text: p.notOffered }
            : money(l.packaging_millimes, lang),
        ],
      ]),
    },
    totals: [],
    settlement: [],
    details: [
      { label: p.fees.distance, value: amount(fees.distance_millimes) },
      {
        label: p.fees.weightIncluded,
        value:
          fees.weight_included_g === null
            ? { text: p.settingOfTheDay }
            : { text: p.kilograms.replace("{kg}", String(fees.weight_included_g / 1000)) },
      },
      { label: p.fees.weightPerKg, value: amount(fees.weight_per_kg_millimes) },
      { label: p.fees.fragile, value: amount(fees.fragile_millimes) },
      { label: p.terms.creditLimit, value: money(terms.credit_limit_millimes, lang) },
      {
        label: p.terms.paymentTerms,
        value: { text: String(terms.payment_terms_days), ltr: true },
      },
      { label: p.terms.codCycle, value: { text: p.weekly } },
      { label: p.terms.codOffset, value: { text: terms.cod_offsets_overdue ? p.yes : p.no } },
      { label: p.validUntil, value: day(noon(quote.valid_until).toISOString()) },
      { label: p.vat, value: { text: c.placeholders.vat } },
      { label: p.stamp, value: { text: c.placeholders.stamp } },
    ],
    ttn: null,
    footer: c.placeholders.legalMentions,
  };
}
