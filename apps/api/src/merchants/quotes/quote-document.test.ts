import { messages } from "@fastgo/i18n";
import { describe, expect, it } from "vitest";
import { render } from "../../invoices/documents/render.ts";
import { merchantQuoteModel, type ZoneNames } from "./quote-document.ts";
import type { MerchantQuoteOut } from "./quotes.service.ts";

// GES-10 (YB3): what the quote's PDF says. Fake data only.

const ID = "5f0c2d7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";
const ZONE = "6f0c2d7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";
const zones: ZoneNames = new Map([[ZONE, { fr: "Alpha", ar: "ألفا", en: "Alpha town" }]]);
const quote = (over: Partial<MerchantQuoteOut> = {}): MerchantQuoteOut => ({
  id: ID,
  number: "DV-0001",
  status: "approved",
  expired: false,
  ticket_ref: null,
  company_id: null,
  company_name: null,
  shop: "Boutique Test",
  phone: "+21620777001",
  email: "devis@example.test",
  valid_until: "2026-12-31",
  terms: {
    credit_limit_millimes: 5_000_000,
    payment_terms_days: 30,
    cod_cycle: "weekly",
    cod_offsets_overdue: true,
  },
  prices: [
    { service: "standard", zone_id: null, base_millimes: 6500, packaging_millimes: 2000 },
    { service: "express", zone_id: ZONE, base_millimes: 9000, packaging_millimes: null },
  ],
  fees: {
    distance_millimes: null,
    weight_included_g: 5000,
    weight_per_kg_millimes: null,
    fragile_millimes: 1500,
  },
  created_by: ID,
  created_by_name: "Test",
  created_at: "2026-12-20T23:30:00.000Z",
  approved_by: ID,
  approved_by_name: "Test",
  approved_at: "2026-12-21T08:00:00.000Z",
  closed_by_name: null,
  closed_at: null,
  contract_id: null,
  price_list_id: null,
  contracted_at: null,
  ...over,
});

describe("GES-10: the PDF of a merchant quote", () => {
  for (const lang of ["fr", "ar", "en"] as const) {
    it(`GES-10: in ${lang}, the rows, the null fees, the placeholders, and no HT, TTC or total`, async () => {
      const p = messages[lang].apiPdf.merchantQuote;
      const model = merchantQuoteModel(quote(), zones, lang);
      expect(model.fileName).toBe("DV-0001.pdf");
      expect(model.table.rows.map((r) => r[1]![0]!.text)).toEqual([
        p.allZones,
        zones.get(ZONE)![lang],
      ]);
      const both = quote().prices.map((l) => ({ ...l, service: "express" as const }));
      expect(
        merchantQuoteModel(quote({ prices: both }), zones, lang).table.rows[0]![1]![0]!.text,
      ).toBe(p.everyOtherZone);
      expect(model.table.rows[1]![3]![0]!.text).toBe(p.notOffered);
      expect(model.table.rows[0]![0]![0]!.text).toBe(messages[lang].offers.standard.name);
      const details = new Map(model.details!.map((f) => [f.label, f.value.text]));
      expect(details.get(p.fees.distance)).toBe(p.settingOfTheDay);
      expect(details.get(p.fees.weightPerKg)).toBe(p.settingOfTheDay);
      expect(details.get(p.vat)).toBe(messages[lang].placeholders.vat);
      expect(details.get(p.stamp)).toBe(messages[lang].placeholders.stamp);
      expect(model.totals).toEqual([]);
      expect(JSON.stringify(model)).not.toMatch(/\b(HT|TTC)\b/);
      const pdf = await render(model);
      expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    });
  }

  it("GES-10: a long grid and its terms render over several pages", async () => {
    const prices = Array.from({ length: 500 }, () => quote().prices[0]!);
    const pdf = await render(merchantQuoteModel(quote({ prices }), zones, "fr"));
    expect(pdf.length).toBeGreaterThan(10_000);
  });
});
