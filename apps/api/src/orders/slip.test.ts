import { messages } from "@fastgo/i18n";
import { formatMillimes } from "@fastgo/i18n/format";
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { describe, expect, it } from "vitest";
import { render } from "../invoices/documents/render.ts";
import { pdfPages, scanPdf, type Rect } from "../pdf/scan.test-util.ts";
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

const surcharges = [
  { code: "night", millimes: 700, ceiling_millimes: 700 },
  { code: "rain", millimes: 1500, ceiling_millimes: 1500 },
  { code: "demand", millimes: 800, ceiling_millimes: 1000 },
] as const;
const slot = { start_at: "2026-12-22T13:00:00.000Z", end_at: "2026-12-22T15:00:00.000Z" };

describe("R204 R207: the surcharges of the slip by name", () => {
  const priced = {
    ...order,
    surcharges: [...surcharges],
    lines: [
      { kind: "base", unit_millimes: 8000, count: 1, millimes: 8000 },
      { kind: "surcharge", unit_millimes: 3000, count: 1, millimes: 3000 },
    ],
  } as unknown as OrderDetailOut;
  const rows = (m: ReturnType<typeof slipModel>) =>
    m.table.rows.map((r) => r.map((cell) => cell[0]!.text));

  it.each(["fr", "ar", "en"] as const)("R207: %s prints one row for each, its amount", (lang) => {
    const c = messages[lang];
    expect(rows(slipModel(priced, lang))).toEqual([
      [c.orders.detail.priceLines.base, formatMillimes(8000, lang)],
      ...surcharges.map((s) => [
        c.order.price.lines.namedSurcharge.replace("{name}", c.order.price.surchargeNames[s.code]),
        formatMillimes(s.millimes, lang),
      ]),
    ]);
  });

  it("R207: without names the generic line stays", () => {
    for (const list of [[], undefined]) {
      const m = slipModel({ ...priced, surcharges: list }, "fr");
      expect(rows(m)[1]).toEqual([
        fr.orders.detail.priceLines.surcharge,
        formatMillimes(3000, "fr"),
      ]);
    }
  });
});

describe("CMD-06: the delivery window of the slip", () => {
  it.each(["fr", "ar", "en"] as const)("CMD-06: %s writes it after the pickup", (lang) => {
    const s = messages[lang].apiPdf.slip;
    const m = slipModel({ ...order, delivery_slot: slot }, lang);
    const labels = m.extra.map((f) => f.label);
    expect(labels[labels.indexOf(s.pickup) + 1]).toBe(s.delivery);
    const planned = slipModel({ ...order, pickup_slot: slot }, lang);
    expect(value(m, s.delivery)).toBe(value(planned, s.pickup));
  });

  it("CMD-06: no field for an order with no window", () => {
    for (const delivery_slot of [null, undefined])
      expect(slipModel({ ...order, delivery_slot }, "fr").extra).toEqual(
        slipModel(order, "fr").extra,
      );
  });
});

type Parcels = OrderDetailOut["parcels"];
const parcels = (n: number, status: (i: number) => string = () => "to_collect"): Parcels =>
  Array.from({ length: n }, (_, i) => ({
    index: i + 1,
    type: "small",
    weight_declared_g: 500,
    status: status(i),
    barcode: `FG-7K4M-2QXP-${i + 1}`,
  })) as unknown as Parcels;
const nineLines = Object.keys(fr.orders.detail.priceLines).map((kind) => ({
  kind,
  count: 1,
  unit_millimes: 1000,
  millimes: 1000,
})) as OrderDetailOut["lines"];
const full = (n: number): OrderDetailOut => ({
  ...order,
  cod_total_millimes: 45000,
  lines: nineLines,
  parcels: parcels(n),
});

describe("CMD-06 LIV-05 BO-08: the barcodes of the order slip", () => {
  it("CMD-06: one per parcel not canceled, counted as the labels count them", () => {
    const list = parcels(3, (i) => (i === 0 ? "canceled" : "to_collect"));
    const m = slipModel({ ...order, parcels: list }, "fr");
    expect(m.barcodes).toEqual({
      title: "Codes-barres des colis",
      items: [
        { caption: "Colis 1 / 2", code: "FG-7K4M-2QXP-2" },
        { caption: "Colis 2 / 2", code: "FG-7K4M-2QXP-3" },
      ],
    });
    expect(slipModel({ ...order, parcels: parcels(1) }, "en").barcodes).toEqual({
      title: "Parcel barcodes",
      items: [{ caption: null, code: "FG-7K4M-2QXP-1" }],
    });
    expect(slipModel({ ...order, parcels: parcels(1) }, "ar").barcodes!.title).toMatch(
      /[\u0600-\u06FF]/,
    );
  });

  it("CMD-06: no section when no parcel has a barcode to show", () => {
    expect(slipModel(order, "fr").barcodes).toBeUndefined();
    expect(
      slipModel({ ...order, parcels: parcels(2, () => "canceled") }, "fr").barcodes,
    ).toBeUndefined();
  });

  it.each([1, 2, 3, 12])(
    "LIV-05: with %i parcels a scanner reads exactly their barcodes, fr and ar",
    async (n) => {
      for (const lang of ["fr", "ar"] as const) {
        const read = await scanPdf(await render(slipModel(full(n), lang)));
        expect(read.flat().sort()).toEqual(
          full(n)
            .parcels.map((p) => p.barcode)
            .sort(),
        );
      }
    },
  );

  it.each([1, 2])("CMD-06: %i parcels, nine price lines and COD stay on one A4 page", async (n) => {
    const address =
      "12 Rue Fictive du Test, résidence Les Jardins Imaginaires, bloc C, 3e étage, appt 14";
    const long = {
      ...full(n),
      sender: { ...order.sender, address },
      recipient: { ...order.recipient, address },
    };
    for (const lang of ["fr", "ar"] as const)
      expect(pdfPages(await render(slipModel(long, lang)))).toHaveLength(1);
  });

  it.each([1, 2])(
    "CMD-06 R207: %i parcels with three surcharges and a delivery window stay on one A4 page",
    async (n) => {
      const address =
        "12 Rue Fictive du Test, résidence Les Jardins Imaginaires, bloc C, 3e étage, appt 14";
      const worst: OrderDetailOut = {
        ...full(n),
        surcharges: [...surcharges],
        delivery_slot: slot,
        lines: nineLines.map((l) => (l.kind === "surcharge" ? { ...l, millimes: 3000 } : l)),
        sender: { ...order.sender, address },
        recipient: { ...order.recipient, address },
      };
      expect(slipModel(worst, "fr").table.rows.length).toBe(nineLines.length + 2);
      for (const lang of ["fr", "ar", "en"] as const)
        expect(pdfPages(await render(slipModel(worst, lang))), lang).toHaveLength(1);
    },
  );

  /** The bars of each barcode: the thin tall rectangles, by line and column of the page. */
  const groups = (pdf: Buffer) => {
    const out = new Map<string, Rect[]>();
    for (const [n, page] of pdfPages(pdf).entries())
      for (const r of page.rects.filter((r) => r.h > 30 && r.w < 6)) {
        const key = `${n} ${r.y.toFixed(1)} ${r.x < page.width / 2 ? 0 : 1}`;
        out.set(key, [...(out.get(key) ?? []), r]);
      }
    return [...out].map(([key, bars]) => ({ column: Number(key.split(" ")[2]), bars }));
  };

  it("LIV-05: bars at least 0.33 mm wide and 15 mm high, with 10 modules of quiet zone inside the cell", async () => {
    const mm = 72 / 25.4;
    const margin = 48;
    const cell = (595.28 - 2 * margin) / 2;
    for (const lang of ["fr", "ar"] as const) {
      const found = groups(await render(slipModel(full(12), lang)));
      expect(found).toHaveLength(12);
      for (const { column, bars } of found) {
        const unit = Math.min(...bars.map((b) => b.w));
        expect(unit).toBeGreaterThanOrEqual(0.33 * mm);
        expect(Math.min(...bars.map((b) => b.h))).toBeGreaterThanOrEqual(15 * mm);
        const start = margin + column * cell;
        expect(Math.min(...bars.map((b) => b.x)) - start).toBeGreaterThanOrEqual(10 * unit);
        expect(start + cell - Math.max(...bars.map((b) => b.x + b.w))).toBeGreaterThanOrEqual(
          10 * unit,
        );
      }
    }
  });

  it("R901: in Arabic the columns are mirrored and the bars are not", async () => {
    const shape = async (lang: "fr" | "ar") => {
      const [first] = groups(await render(slipModel(full(1), lang)));
      const left = Math.min(...first!.bars.map((b) => b.x));
      return {
        column: first!.column,
        bars: first!.bars.map((b) => [(b.x - left).toFixed(2), b.w.toFixed(2)]),
      };
    };
    const [french, arabic] = [await shape("fr"), await shape("ar")];
    expect([french.column, arabic.column]).toEqual([0, 1]);
    expect(arabic.bars).toEqual(french.bars);
  });
});
