import { messages } from "@fastgo/i18n";
import { formatDate, formatMillimes } from "@fastgo/i18n/format";
import { describe, expect, it } from "vitest";
import type { InvoiceDetailOut } from "../invoices.service.ts";
import { creditNoteModel, invoiceModel, noon, receiptModel, type PaymentRow } from "./model.ts";

// INV7 (ESP-05, R602, R608, FIN-03): what each document says. Fake data only.

const detail = (over: Partial<InvoiceDetailOut> = {}): InvoiceDetailOut => ({
  id: "00000000-0000-4000-8000-000000000001",
  number: "FAC-2026-0000001",
  issued_at: "2026-10-28T23:30:00.000Z",
  customer_id: "00000000-0000-4000-8000-000000000002",
  net_millimes: 8000,
  vat_millimes: null,
  stamp_millimes: null,
  total_millimes: 8000,
  due_millimes: 8000,
  status: "unpaid",
  buyer: { name: "Client Fictif", address: "Rue Test", tax_number: null },
  lines: [
    {
      order_id: "00000000-0000-4000-8000-000000000003",
      tracking_number: "FG-TEST-0001",
      kind: "freight",
      parcel_index: null,
      service: "standard",
      net_millimes: 8000,
      vat_rate: null,
    },
  ],
  el_fatoora: { status: "notSent", ttn_reference: null, qr_payload: null, accepted_at: null },
  ...over,
});
const values = (fields: { label: string; value: { text: string } }[]) =>
  fields.map((f) => [f.label, f.value.text]);
const all = (model: unknown) => JSON.stringify(model);
const nb = (s: string) => s.replace(/ /g, "\u00a0");

describe("ESP-05: the invoice", () => {
  it("ESP-05 R602: VAT and stamp not given print their placeholders; the seller mentions are placeholders", () => {
    const m = invoiceModel(detail(), "fr");
    expect(values(m.totals)).toEqual([
      ["Total HT", nb("8,000 TND")],
      ["TVA", "[TVA]"],
      ["Timbre fiscal", "[TIMBRE]"],
      ["Total TTC", nb("8,000 TND")],
    ]);
    expect(m.seller.lines.map((l) => l.text)).toEqual(["Apex Express Delivery", "[ADRESSE]"]);
    expect(m.seller.taxId?.value.text).toBe("[MATRICULE]");
    expect(m.footer).toBe("[MENTIONS LÉGALES]");
    expect(m.fileName).toBe("FAC-2026-0000001.pdf");
  });

  it("ESP-05 R602: stored amounts are copied even when they do not add up", () => {
    const m = invoiceModel(
      detail({ net_millimes: 1000, vat_millimes: 7, stamp_millimes: 600, total_millimes: 999999 }),
      "en",
    );
    expect(values(m.totals).map((v) => v[1])).toEqual(
      ["1.000 TND", "0.007 TND", "0.600 TND", "999.999 TND"].map(nb),
    );
  });

  it("CMD-10: a discounted transport line prints the price before the discount, then the discount; the total is unchanged", () => {
    const m = invoiceModel(
      detail({ lines: [{ ...detail().lines[0]!, discount_millimes: 950 }] }),
      "fr",
    );
    // net 8 000 = 8 950 - 950
    expect(m.table.rows.map((r) => r.map((c) => c.map((t) => t.text)))).toEqual([
      [["Livraison Standard", "FG-TEST-0001"], [nb("8,950 TND")]],
      [["Remise (code promo)", "FG-TEST-0001"], [nb("-0,950 TND")]],
    ]);
    expect(values(m.totals)[0]).toEqual(["Total HT", nb("8,000 TND")]);
  });

  it("ESP-05: number, Tunis day, buyer as written, line labels and settlement status", () => {
    const m = invoiceModel(
      detail({
        status: "partial",
        due_millimes: 3000,
        buyer: { name: "Societe Fictive", address: null, tax_number: "TN-FAKE-77" },
        lines: [
          ...detail().lines,
          { ...detail().lines[0]!, kind: "returnFee", parcel_index: 2, net_millimes: 4000 },
          { ...detail().lines[0]!, kind: "cancelFee", net_millimes: 500 },
          { ...detail().lines[0]!, kind: "travelFee", net_millimes: 5000 },
          { ...detail().lines[0]!, kind: "retryFee", net_millimes: 3000 },
        ],
      }),
      "fr",
    );
    expect(m.number.value).toEqual({ text: "FAC-2026-0000001", ltr: true });
    expect(m.date.value.text).toBe("29 octobre 2026"); // 23:30 UTC is the next day in Tunis
    expect(m.buyer.lines.map((l) => l.text)).toEqual(["Societe Fictive"]);
    expect(m.buyer.taxId?.value.text).toBe("TN-FAKE-77");
    expect(m.table.rows.map((r) => r.map((c) => c.map((t) => t.text)))).toEqual([
      [["Livraison Standard", "FG-TEST-0001"], [nb("8,000 TND")]],
      [["Frais de retour, colis 2", "FG-TEST-0001"], [nb("4,000 TND")]],
      [["Frais d'annulation", "FG-TEST-0001"], [nb("0,500 TND")]],
      [["Frais de déplacement", "FG-TEST-0001"], [nb("5,000 TND")]],
      [["Nouvelle tentative de livraison", "FG-TEST-0001"], [nb("3,000 TND")]], // T43 R504
    ]);
    expect(values(m.settlement)).toEqual([
      ["Statut de règlement", "Partielle"],
      ["Reste à régler", nb("3,000 TND")],
    ]);
  });

  it("ESP-05 R901: titles in fr, ar and en", () => {
    for (const lang of ["fr", "ar", "en"] as const) {
      expect(invoiceModel(detail(), lang).title).toBe(messages[lang].apiPdf.title.invoice);
      expect(receiptModel(detail(), [], lang).title).toBe(messages[lang].apiPdf.title.receipt);
    }
  });

  it("FIN-03: TTN accepted gives the identifier and the QR; queued and rejected a status text; notSent nothing", () => {
    const ttn = (status: "accepted" | "queued" | "rejected" | "notSent") =>
      invoiceModel(
        detail({
          el_fatoora: {
            status,
            ttn_reference: status === "accepted" ? "TTN-FAKE-1" : null,
            qr_payload: status === "accepted" ? "fake-qr-payload" : null,
            accepted_at: null,
          },
        }),
        "fr",
      ).ttn;
    expect(ttn("accepted")).toMatchObject({
      qr: "fake-qr-payload",
      reference: { value: { text: "TTN-FAKE-1", ltr: true } },
    });
    for (const s of ["queued", "rejected"] as const) {
      expect(ttn(s)).toEqual({ text: messages.fr.apiPdf.ttn[s], reference: null, qr: null });
    }
    expect(ttn("notSent")).toBeNull();
  });
});

const payment = (over: Partial<PaymentRow> = {}): PaymentRow => ({
  paid_on: "2026-11-02",
  method: "cash",
  reference: "REC-1",
  amount_millimes: 3000,
  canceled_at: null,
  ...over,
});

describe("ESP-05 R608: the receipt", () => {
  it("R608: lists the valid payments only, with total paid, due and status", () => {
    const m = receiptModel(
      detail({ status: "partial", due_millimes: 3000 }),
      [
        payment(),
        payment({ reference: "CANCELED-REF", canceled_at: new Date(), amount_millimes: 7777 }),
        payment({ paid_on: "2026-11-05", method: "check", reference: null, amount_millimes: 2000 }),
      ],
      "fr",
    );
    expect(m.table.rows.map((r) => r.map((c) => c.map((t) => t.text)))).toEqual([
      [["2 novembre 2026"], ["Espèces"], ["REC-1"], [nb("3,000 TND")]],
      [["5 novembre 2026"], ["Chèque"], ["Sans référence"], [nb("2,000 TND")]],
    ]);
    expect(all(m)).not.toContain("CANCELED-REF");
    expect(values(m.totals)).toEqual([
      ["Total réglé", nb("5,000 TND")],
      ["Reste à régler", nb("3,000 TND")],
    ]);
    expect(values(m.settlement)).toEqual([["Statut de règlement", "Partielle"]]);
    expect(m.fileName).toBe("receipt-FAC-2026-0000001.pdf");
    // The receipt has no date of its own: the day shown is named as the invoice's.
    expect(m.date.label).toBe("Date de la facture");
    expect(m.documentDate.toISOString().slice(0, 10)).toBe("2026-11-05");
  });
});

describe("ESP-05: the invoice lists its issued credit notes", () => {
  const notes = [
    { number: "AV-2026-0000001", issued_at: "2026-11-02T23:30:00.000Z", total_millimes: 500 },
  ];
  it.each(["fr", "ar", "en"] as const)(
    "%s: number, Tunis day and amount after the total, before what is left",
    (lang) => {
      const m = invoiceModel(detail({ due_millimes: 7500 }), lang, notes);
      const last = m.totals.at(-1)!;
      expect(last.label).toContain("AV-2026-0000001");
      expect(last.label).toContain(formatDate(notes[0]!.issued_at, lang));
      expect(last.value).toEqual({ text: formatMillimes(-500, lang), ltr: true });
      expect(m.totals.at(-2)!.value.text).toBe(formatMillimes(8000, lang));
      // The total stays the line that counts on paper, not the credit note under it.
      expect(m.totals.filter((line) => line.strong)).toEqual([m.totals.at(-2)]);
    },
  );
  it("nothing without a credit note", () => {
    expect(invoiceModel(detail(), "fr", []).totals).toEqual(invoiceModel(detail(), "fr").totals);
    expect(invoiceModel(detail(), "fr").totals).toHaveLength(4);
  });
});

describe("ESP-05 R603: the credit note", () => {
  it("R603: its number and day, the invoice it corrects, the buyer, the amount; never the reason", () => {
    const note = {
      number: "AV-2026-0000004",
      issued_at: "2026-11-10T09:00:00.000Z",
      total_millimes: 4000,
      reason: "MOTIF INTERNE",
    };
    const m = creditNoteModel(note, detail(), "fr");
    expect(m.title).toBe("Avoir");
    expect(m.number.value.text).toBe("AV-2026-0000004");
    expect(m.date.value.text).toBe("10 novembre 2026");
    expect(values(m.extra)).toEqual([
      ["Facture corrigée", "FAC-2026-0000001"],
      ["Date de la facture", "29 octobre 2026"],
    ]);
    expect(m.buyer.lines.map((l) => l.text)).toEqual(["Client Fictif", "Rue Test"]);
    expect(values(m.totals)).toEqual([["Montant de l'avoir (TTC)", nb("4,000 TND")]]);
    expect(all(m)).not.toContain("MOTIF INTERNE");
    expect(m.fileName).toBe("AV-2026-0000004.pdf");
  });

  it("FIN-04 R604 a credit note prints where it is with TTN: the sentence, the identifier and the QR once accepted", () => {
    const note = {
      number: "AV-2026-0000004",
      issued_at: "2026-11-10T10:00:00.000Z",
      total_millimes: 4000,
    };
    const of = (status: "notSent" | "queued" | "accepted" | "rejected") =>
      creditNoteModel(
        {
          ...note,
          el_fatoora: {
            status,
            ttn_reference: status === "accepted" ? "TTN-FAKE-9" : null,
            qr_payload: status === "accepted" ? "QR-FAKE" : null,
            accepted_at: status === "accepted" ? "2026-11-10T11:00:00.000Z" : null,
          },
        },
        // the invoice's own state is not the credit note's
        detail(),
        "fr",
      ).ttn;
    expect(of("notSent")).toBeNull();
    expect(of("queued")).toMatchObject({
      text: "Avoir en attente d'enregistrement sur El Fatoora.",
      qr: null,
    });
    expect(of("rejected")?.text).toBe("Enregistrement de l'avoir sur El Fatoora refusé.");
    expect(of("accepted")).toMatchObject({
      text: "Avoir enregistré sur El Fatoora.",
      reference: { label: "Identifiant TTN", value: { text: "TTN-FAKE-9" } },
      qr: "QR-FAKE",
    });
  });
});

describe("FIN-02: what a monthly invoice adds", () => {
  const monthly = () => detail({ period: "2026-12", due_on: "2027-02-15" });
  it.each([
    ["fr", "décembre 2026"],
    ["en", "December 2026"],
    ["ar", "ديسمبر 2026"],
  ] as const)("FIN-02 R602: %s writes the month billed and the due date", (lang, month) => {
    const c = messages[lang];
    const m = invoiceModel(monthly(), lang);
    expect(values(m.extra)).toEqual([
      [c.invoices.detail.period, month],
      [c.invoices.detail.dueOn, formatDate(noon("2027-02-15"), lang)],
    ]);
  });

  it("FIN-02: a per-order invoice has neither, and each shows only what it has", () => {
    expect(invoiceModel(detail(), "fr").extra).toEqual([]);
    expect(invoiceModel(detail({ period: "2026-01" }), "en").extra).toHaveLength(1);
  });
});

describe("R207: the surcharges of a freight line by name", () => {
  const [freight] = detail().lines;
  const named = (discount: number | null = null) =>
    detail({
      lines: [
        {
          ...freight!,
          net_millimes: 8000,
          discount_millimes: discount,
          surcharges: [
            { code: "night", millimes: 700 },
            { code: "rain", millimes: 1500 },
          ],
        },
      ],
    });
  const rows = (m: ReturnType<typeof invoiceModel>) =>
    m.table.rows.map((r) => r.map((cell) => cell.map((v) => v.text)));

  it.each(["fr", "ar", "en"] as const)(
    "R207 R602: %s prints the freight without them, one row each, then the discount",
    (lang) => {
      const c = messages[lang];
      const name = (code: "night" | "rain") =>
        c.order.price.lines.namedSurcharge.replace("{name}", c.order.price.surchargeNames[code]);
      const freightText = c.apiPdf.lines.freight.replace("{service}", c.apiPdf.service.standard);
      const row = (text: string, millimes: number) => [
        [text, "FG-TEST-0001"],
        [formatMillimes(millimes, lang)],
      ];
      expect(rows(invoiceModel(named(1000), lang))).toEqual([
        row(freightText, 8000 + 1000 - 2200),
        row(name("night"), 700),
        row(name("rain"), 1500),
        row(c.apiPdf.lines.discount, -1000),
      ]);
      expect(rows(invoiceModel(named(), lang))).toEqual([
        row(freightText, 5800),
        row(name("night"), 700),
        row(name("rain"), 1500),
      ]);
      expect(invoiceModel(named(), lang).totals).toEqual(invoiceModel(detail(), lang).totals);
    },
  );

  it("R602: a line with no names, an old invoice, keeps one freight row", () => {
    const old = detail({ lines: [{ ...freight!, surcharges: [] }] });
    expect(rows(invoiceModel(old, "fr"))).toEqual(rows(invoiceModel(detail(), "fr")));
    expect(rows(invoiceModel(old, "fr"))).toHaveLength(1);
  });
});
