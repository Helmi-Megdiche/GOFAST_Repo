import { describe, expect, it } from "vitest";
import { invoiceRow } from "./invoice-rows";
import type { InvoiceSummary } from "./invoices";
import { invoicesCsvFileName, invoicesToCsv, type InvoiceCsvLabels } from "./invoices-csv";

const TODAY = "2026-12-04";
const base: InvoiceSummary = {
  id: "i1",
  number: "FAC-2026-0000012",
  issued_at: "2026-10-31T23:30:00Z",
  customer_id: "c1",
  net_millimes: 1000,
  vat_millimes: null,
  stamp_millimes: null,
  total_millimes: 1638000,
  due_millimes: 1180000,
  status: "unpaid",
};
const labels: InvoiceCsvLabels = {
  locale: "fr",
  headers: {
    number: "Numéro",
    customer: "Client",
    issued: "Date",
    due: "Échéance",
    daysLate: "Jours de retard",
    totalMillimes: "Montant (millimes)",
    total: "Montant",
    dueMillimes: "Reste dû (millimes)",
    dueAmount: "Reste dû",
    settlement: "Règlement",
    elFatoora: "El Fatoora",
  },
  settlement: (s) => `S:${s}`,
  elFatoora: (s) => `F:${s}`,
};
const csv = (...invoices: Partial<InvoiceSummary>[]) =>
  invoicesToCsv(
    invoices.map((over) => invoiceRow({ ...base, ...over }, TODAY)),
    labels,
  );
const lines = (text: string) => text.slice(1, -2).split("\r\n");

describe("FIN-03 FIN-07 DR25 RA17 invoices CSV", () => {
  it("starts with a BOM, uses CRLF and writes the columns in order", () => {
    const text = csv({
      customer_name: "Maison Rim",
      due_on: "2026-10-31",
      overdue: true,
      status: "partial",
      el_fatoora_status: "accepted",
    });
    expect(text.startsWith("\uFEFF")).toBe(true);
    expect(lines(text)).toEqual([
      "Numéro;Client;Date;Échéance;Jours de retard;Montant (millimes);Montant;Reste dû (millimes);Reste dû;Règlement;El Fatoora",
      expect.stringMatching(
        /^FAC-2026-0000012;Maison Rim;2026-11-01;2026-10-31;34;1638000;1\s638,000\sTND;1180000;1\s180,000\sTND;S:partial \/ S:late;F:accepted$/,
      ),
    ]);
  });
  it("leaves absent values empty, a null due date included", () => {
    expect(lines(csv({ due_on: null }))[1]).toMatch(
      /^FAC-2026-0000012;;2026-11-01;;;1638000;.*;S:unpaid;$/,
    );
  });
  it("guards a formula in a name, keeps a comma and Arabic as they are", () => {
    const rows = lines(
      csv(
        { customer_name: '=HYPERLINK("x")' },
        { customer_name: "Rim, fils" },
        { customer_name: "متجر الياسمين" },
      ),
    );
    expect(rows[1]).toContain(`;"'=HYPERLINK(""x"")";`);
    expect(rows[2]).toContain(";Rim, fils;");
    expect(rows[3]).toContain(";متجر الياسمين;");
  });
  it("names the file with the Tunis day", () => {
    expect(invoicesCsvFileName(new Date("2026-12-03T23:30:00Z"))).toBe(
      "apex-delivery-factures-2026-12-04.csv",
    );
  });
});
