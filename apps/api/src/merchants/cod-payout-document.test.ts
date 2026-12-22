import { describe, expect, it } from "vitest";
import { render } from "../invoices/documents/render.ts";
import { codPayoutModel } from "./cod-payout-document.ts";
import type { CodPayoutOut } from "./cod-payouts.service.ts";

const ID = "5f0c2d7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";
const payout = (over: Partial<CodPayoutOut> = {}): CodPayoutOut => ({
  id: ID,
  company_id: ID,
  company_name: "Boutique Test",
  payout_on: "2026-12-22",
  period_from: "2026-12-15",
  period_to: "2026-12-21",
  status: "transferred",
  parcel_count: 1,
  collected_millimes: 48_500,
  fees_millimes: 500,
  deducted_millimes: 12_000,
  net_millimes: 36_000,
  prepared_at: "2026-12-22T08:00:00Z",
  transferred_on: "2026-12-23",
  transfer_reference: "VIR-TEST",
  lines: [
    {
      parcel_id: ID,
      barcode: "PTEST",
      tracking_number: "FG-7K4M-2QXP",
      recipient_name: "Destinataire Test",
      delivered_at: "2026-12-17T23:30:00Z", // the 18th in Tunis
      cod_millimes: 48_500,
      collected_millimes: 48_500,
      fee_millimes: 500,
    },
  ],
  deductions: [
    {
      invoice_id: ID,
      invoice_number: "FAC-2026-0000001",
      due_on: "2026-12-10",
      amount_millimes: 12_000,
    },
  ],
  ...over,
});
/** Amounts hold no-break spaces. */
const flat = (rows: { text: string }[][]) =>
  rows.map((c) => c.map((v) => v.text.replace(/\s/g, " ")));

describe("MER7 PRO-04 R707: the payout statement as a document", () => {
  it("T28: one row per parcel then per invoice taken; the net column adds up to what is sent", () => {
    const m = codPayoutModel(payout(), "fr");
    expect(m.fileName).toBe("cod-2026-12-22.pdf");
    expect(m.table.rows.map(flat)).toEqual([
      [
        ["FG-7K4M-2QXP", "Destinataire Test"],
        ["18 décembre 2026"],
        ["48,500 TND"],
        ["0,500 TND"],
        ["48,000 TND"],
      ],
      [
        ["FAC-2026-0000001", "Facture en retard"],
        ["10 décembre 2026", "Échéance"],
        [""],
        [""],
        ["-12,000 TND"],
      ],
    ]);
    expect(flat(m.totals.map((f) => [f.value])).flat()).toEqual([
      "48,500 TND",
      "-0,500 TND",
      "-12,000 TND",
      "36,000 TND",
    ]);
    expect(m.settlement.map((f) => f.value.text)).toEqual(["Viré le 23 décembre 2026", "VIR-TEST"]);
  });

  it("EX11: with no recipient name (the staff) the parcel has its number alone; a payout not sent names no date", () => {
    const line = { ...payout().lines[0]! };
    delete line.recipient_name;
    const m = codPayoutModel(
      payout({
        status: "prepared",
        transferred_on: null,
        transfer_reference: null,
        lines: [line],
        deductions: [],
      }),
      "fr",
    );
    expect(m.table.rows).toHaveLength(1);
    expect(m.table.rows[0]![0]).toHaveLength(1);
    expect(m.settlement.map((f) => f.value.text)).toEqual(["À virer"]);
  });

  it("a long statement goes on over more pages, in the three languages", async () => {
    const lines = Array.from({ length: 60 }, () => payout().lines[0]!);
    for (const lang of ["fr", "ar", "en"] as const) {
      const pdf = (await render(codPayoutModel(payout({ lines }), lang))).toString("latin1");
      expect(pdf.match(/\/Type \/Page\b(?!s)/g)!.length).toBeGreaterThan(2);
    }
  });
});
