import { describe, expect, it } from "vitest";
import {
  CSV_COLUMNS,
  csvCell,
  csvFileName,
  ordersToCsv,
  type CsvLabels,
  type CsvOrder,
} from "./orders-csv";

// BO-03: the CSV export of A02. Fake orders only.
const labels: CsvLabels = {
  locale: "fr",
  headers: {
    tracking: "Numéro",
    created: "Créée le",
    status: "Statut",
    sender: "Expéditeur",
    from: "Départ",
    to: "Arrivée",
    service: "Offre",
    payment: "Règlement",
    totalMillimes: "Total TTC (millimes)",
    total: "Total TTC (TND)",
    codMillimes: "Contre-remboursement (millimes)",
    cod: "Contre-remboursement (TND)",
  },
  status: (s) => `S:${s}`,
  service: (s) => `O:${s}`,
  payment: (p) => `P:${p}`,
  closedName: "Compte fermé",
};

const order = (over: Partial<CsvOrder> = {}): CsvOrder => ({
  tracking_number: "FG-R9XT-4MLA",
  created_at: "2026-12-10T07:50:00Z",
  status: "in_transit",
  service: "express",
  payment_mode: "cashPickup",
  total_millimes: 16660,
  cod_total_millimes: 48500,
  sender: { name: "Yasmine B." },
  departure: { zone_name: "Lac 2" },
  arrival: { zone_name: "La Marsa" },
  ...over,
});

describe("csvCell (RFC 4180 and formula guard)", () => {
  it("leaves a plain value alone", () => expect(csvCell("abc")).toBe("abc"));
  it("quotes a comma, a quote, CR and LF, and doubles inner quotes", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("a\nb")).toBe('"a\nb"');
    expect(csvCell("a\r\nb")).toBe('"a\r\nb"');
  });
  it.each(["=1+1", "+1", "-1", "@x", "\tx", "\rx"])("guards %j with a leading apostrophe", (v) => {
    expect(csvCell(v).replace(/^"/, "")).toMatch(/^'/);
  });
  it("guards a formula after a `;` or a line break, where a spreadsheet may cut the cell", () => {
    expect(csvCell("vu;=1+1")).toBe("vu;'=1+1");
    expect(csvCell("vu; @x;-2")).toBe("vu; '@x;'-2");
    expect(csvCell("vu\n+1")).toBe(`"vu\n'+1"`);
    expect(csvCell("a-b; c=d")).toBe("a-b; c=d");
    expect(csvCell('x;"=1+1;')).toBe(`"x;""'=1+1;"`);
    expect(csvCell("x;\u00a0=1")).toBe("x;\u00a0'=1");
  });
  it("quotes a guarded value that also needs quotes", () => {
    expect(csvCell("=A1,B1")).toBe(`"'=A1,B1"`);
  });
});

describe("ordersToCsv", () => {
  it("starts with a UTF-8 BOM, then the header row, with CRLF line ends and no trailing blank line", () => {
    const csv = ordersToCsv([order(), order({ tracking_number: "FG-AAAA-BBBB" })], labels);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    const lines = csv.slice(1).split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(CSV_COLUMNS.map((c) => labels.headers[c]).join(","));
    expect(csv.includes("\n\n")).toBe(false);
    expect(csv.endsWith("\r\n")).toBe(false);
    expect(csv.replace(/\r\n/g, "").includes("\n")).toBe(false);
  });

  it("writes millimes as integers, the formatted amount, Tunis time and labelled enums", () => {
    const row = ordersToCsv([order()], labels).slice(1).split("\r\n")[1]!;
    expect(row).toBe(
      [
        "FG-R9XT-4MLA",
        "2026-12-10 08:50",
        "S:in_transit",
        "Yasmine B.",
        "Lac 2",
        "La Marsa",
        "O:express",
        "P:cashPickup",
        "16660",
        '"16,660\u00a0TND"',
        "48500",
        '"48,500\u00a0TND"',
      ].join(","),
    );
  });

  it("shows Tunis time across the date line and summer/winter offset", () => {
    const rows = ordersToCsv([order({ created_at: "2026-12-10T23:30:00Z" })], labels);
    expect(rows).toContain("2026-12-11 00:30");
  });

  it("uses the closed-account label when the sender name is null, and a zero COD when there is none", () => {
    const row = ordersToCsv([order({ sender: { name: null }, cod_total_millimes: 0 })], labels)
      .slice(1)
      .split("\r\n")[1]!;
    expect(row).toContain("Compte fermé");
    expect(row.endsWith(',0,"0,000\u00a0TND"')).toBe(true);
  });

  it("guards a sender name that looks like a formula", () => {
    const csv = ordersToCsv([order({ sender: { name: "=HYPERLINK(1)" } })], labels);
    expect(csv).toContain(",'=HYPERLINK(1),");
  });

  it("gives only the header for no order", () => {
    expect(ordersToCsv([], labels).slice(1).split("\r\n")).toHaveLength(1);
  });
});

describe("csvFileName", () => {
  it("uses the Tunis date", () => {
    expect(csvFileName(new Date("2026-12-10T23:30:00Z"))).toBe("gofast-commandes-2026-12-11.csv");
    expect(csvFileName(new Date("2026-12-10T10:00:00Z"))).toBe("gofast-commandes-2026-12-10.csv");
  });
});
