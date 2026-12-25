import { describe, expect, it, vi } from "vitest";
import { charactersOf } from "../../pdf/measured.test-util.ts";
import { render } from "./render.ts";
import { invoiceModel } from "./model.ts";
import type { InvoiceDetailOut } from "../invoices.service.ts";

vi.mock("../../pdf/bidi.ts", async (original) =>
  (await import("../../pdf/measured.test-util.ts")).countMeasured(original),
);

// INV7 (ESP-05, FIN-03): the model becomes a PDF. The layout itself is looked at on rendered samples.
const detail: InvoiceDetailOut = {
  id: "00000000-0000-4000-8000-000000000001",
  number: "FAC-2026-0000001",
  issued_at: "2026-10-28T09:00:00.000Z",
  customer_id: "00000000-0000-4000-8000-000000000002",
  net_millimes: 8000,
  vat_millimes: 1520,
  stamp_millimes: null,
  total_millimes: 9520,
  due_millimes: 0,
  status: "paid",
  buyer: { name: "Client Fictif", address: "نهج ابن خلدون", tax_number: null },
  lines: [
    {
      order_id: "00000000-0000-4000-8000-000000000003",
      tracking_number: "FG-TEST-0001",
      kind: "freight",
      parcel_index: null,
      service: "express",
      net_millimes: 8000,
      vat_rate: null,
    },
  ],
  el_fatoora: { status: "notSent", ttn_reference: null, qr_payload: null, accepted_at: null },
};
const accepted: InvoiceDetailOut = {
  ...detail,
  el_fatoora: {
    status: "accepted",
    ttn_reference: "TTN-FAKE-1",
    qr_payload: "fake-qr-payload",
    accepted_at: "2026-10-28T10:00:00.000Z",
  },
};
const pages = (pdf: Buffer) => pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length;

describe("ESP-05: render", () => {
  it("ESP-05: fr and ar give a one-page PDF with embedded fonts and no Helvetica", async () => {
    for (const lang of ["fr", "ar"] as const) {
      const pdf = await render(invoiceModel(detail, lang));
      expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
      expect(pages(pdf)).toBe(1);
      const source = pdf.toString("latin1");
      expect(source).not.toContain("Helvetica");
      expect(source).toContain(lang === "ar" ? "NotoSansArabic" : "Inter");
    }
  });

  it("ESP-05: the same document gives the same bytes", async () => {
    const a = await render(invoiceModel(detail, "fr"));
    const b = await render(invoiceModel(detail, "fr"));
    expect(a.equals(b)).toBe(true);
  });

  it("FIN-03: the accepted invoice carries the QR, a bigger file", async () => {
    const without = await render(invoiceModel(detail, "fr"));
    const withQr = await render(invoiceModel(accepted, "fr"));
    expect(withQr.length).toBeGreaterThan(without.length);
  });

  it("ESP-05: a long word with no space is cut to the column, on the same page", async () => {
    const long = { ...detail, buyer: { ...detail.buyer, address: "A".repeat(500) } };
    expect(pages(await render(invoiceModel(long, "fr")))).toBe(1);
  });

  it("ESP-05: an address of any length does not hold the server", async () => {
    // Before, 10 000 characters took 9 s. The characters measured are counted, not the time.
    const cost = (address: string) =>
      charactersOf(() =>
        render(invoiceModel({ ...detail, buyer: { ...detail.buyer, address } }, "fr")),
      );
    for (const c of ["a", "a "]) {
      const [short, long] = [await cost(c.repeat(1_000)), await cost(c.repeat(50_000))];
      // Every line of the address is drawn: the same cost for each character, whatever the length (17 on 25 Dec 2026).
      expect(short / (1_000 * c.length), c).toBeLessThan(25);
      expect(long / short, c).toBeLessThan(55);
    }
  }, 60_000);

  it("ESP-05: many lines go on to a second page instead of being cut", async () => {
    const many = { ...detail, lines: Array.from({ length: 20 }, () => detail.lines[0]!) };
    expect(pages(await render(invoiceModel(many, "fr")))).toBeGreaterThan(1);
  });
});
