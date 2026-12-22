import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { describe, expect, it } from "vitest";
import { render } from "../invoices/documents/render.ts";
import { slipModel } from "./slip.ts";
import type { OrderDetailOut } from "./orders.service.ts";

// CMD-06 (CLX1): what the order slip says, in the three languages, and that the PDF draws it.
const order = {
  tracking_number: "FG-TEST-0001",
  status: "received",
  service: "express",
  payment_mode: "cashPickup",
  total_millimes: 9520,
  cod_total_millimes: 0,
  fragile: true,
  created_at: "2026-12-20T09:00:00.000Z",
  pickup_slot: { start_at: "2026-12-21T08:00:00.000Z", end_at: "2026-12-21T10:00:00.000Z" },
  sender: {
    name: "Client Fictif",
    phone: "+21620000001",
    address: "1 rue Fictive",
    city: "Ariana",
  },
  recipient: {
    name: "Nom Fictif",
    phone: "+21620000002",
    address: "2 rue Fictive",
    city: "Ben Arous",
  },
  parcels: [
    { index: 1, type: "small", weight_declared_g: 1500 },
    { index: 2, type: "small", weight_declared_g: 700 },
  ],
  lines: [
    { kind: "base", unit_millimes: 8000, count: 1, millimes: 8000 },
    { kind: "vat", unit_millimes: 1520, count: 1, millimes: 1520 },
    { kind: "stamp", unit_millimes: null, count: 1, millimes: null },
  ],
} as unknown as OrderDetailOut;

const texts = (m: ReturnType<typeof slipModel>): string => JSON.stringify(m);
const value = (m: ReturnType<typeof slipModel>, label: string) =>
  m.extra.find((f) => f.label === label)?.value.text;

describe("CMD-06: order slip model", () => {
  it("CMD-06: French slip: title, number, parties, extras, price lines and total", () => {
    const m = slipModel(order, "fr");
    expect(m.title).toBe("Bon de commande");
    expect(m.fileName).toBe("FG-TEST-0001.pdf");
    expect(m.number.value).toEqual({ text: "FG-TEST-0001", ltr: true });
    expect(m.documentDate.toISOString()).toBe(order.created_at);
    expect(m.seller.label).toBe("Expéditeur");
    expect(m.seller.lines).toContainEqual({ text: "+216 20 000 001", ltr: true });
    expect(m.buyer.lines.map((l) => l.text)).toEqual([
      "Nom Fictif",
      "+216 20 000 002",
      "2 rue Fictive",
      "Ben Arous",
    ]);
    expect(value(m, "Offre")).toBe("Express");
    expect(value(m, "État")).toBe("Reçue");
    // Africa/Tunis is UTC+1.
    expect(value(m, "Collecte")).toMatch(/09\sh\s00/);
    expect(value(m, "Collecte")).toMatch(/11\sh\s00/);
    expect(value(m, "Règlement")).toBe("Espèces à l'enlèvement");
    expect(value(m, "Nombre de colis")).toBe("2");
    expect(value(m, "Type d'envoi")).toBe("Petit colis");
    expect(value(m, "Poids déclaré total")).toBe("2,2 kg");
    expect(value(m, "Fragile")).toBe("Oui");
    expect(m.table.rows).toHaveLength(3);
    expect(m.table.rows[2]![1]![0]!.text).toBe("[PRIX]");
    expect(m.totals.at(-1)!.value.text).toContain("9,520");
    expect(m.settlement).toEqual([]);
    expect(m.footer).toContain("pas une facture");
    expect(m.ttn).toBeNull();
  });

  it("CMD-06: Arabic and English use their own catalog", () => {
    expect(slipModel(order, "en").title).toBe("Order slip");
    expect(slipModel(order, "en").lang).toBe("en");
    const ar = slipModel(order, "ar");
    expect(ar.title).not.toBe("Order slip");
    expect(ar.title).toMatch(/[\u0600-\u06FF]/);
    expect(texts(ar)).not.toContain("Expéditeur");
  });

  it("R105: a closed account leaves its values out, never the word null", () => {
    const closed = { name: null, phone: null, address: null, city: null };
    const m = slipModel({ ...order, sender: closed, recipient: closed }, "fr");
    expect(m.seller.lines).toEqual([]);
    expect(m.buyer.lines).toEqual([]);
    expect(texts(m)).not.toMatch(/"null"|null kg/);
  });

  it("CMD-06: a canceled order says so", () => {
    expect(value(slipModel({ ...order, status: "canceled" }, "fr"), "État")).toBe("Annulée");
  });

  it("R708: the COD is its own field and never part of the total", () => {
    const m = slipModel({ ...order, cod_total_millimes: 45000 }, "fr");
    expect(m.settlement).toHaveLength(1);
    expect(m.settlement[0]!.value.text).toContain("45,000");
    expect(m.totals).toEqual(slipModel(order, "fr").totals);
  });

  it("CMD-06: with the nine price lines, long addresses and COD, fr and ar fit one A4 page", async () => {
    const kinds = Object.keys(
      fr.orders.detail.priceLines,
    ) as (typeof order.lines)[number]["kind"][];
    const address =
      "12 Rue Fictive du Test, résidence Les Jardins Imaginaires, bloc C, 3e étage, appt 14";
    const full = {
      ...order,
      cod_total_millimes: 45000,
      lines: kinds.map((kind) => ({
        kind,
        count: 1,
        unit_millimes: 1000,
        millimes: 1000,
      })) as OrderDetailOut["lines"],
      sender: { ...order.sender, address },
      recipient: { ...order.recipient, address },
    };
    expect(full.lines.length).toBeGreaterThanOrEqual(9);
    for (const lang of ["fr", "ar"] as const) {
      const pdf = await render(slipModel(full, lang));
      expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
      expect(pdf.toString("latin1").match(/\/Type \/Page\b/g)).toHaveLength(1);
    }
  });
});
