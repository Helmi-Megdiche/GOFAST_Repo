import { describe, expect, it } from "vitest";
import { invoiceRow } from "./invoice-rows";
import type { InvoiceSummary } from "./invoices";

const TODAY = "2026-12-04";
const invoice = (over: Partial<InvoiceSummary> = {}): InvoiceSummary => ({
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
  ...over,
});

describe("FIN-03 FIN-07 DR25 RA17 one row of the invoice list", () => {
  it("shows nothing for a field the API does not send, never a guess", () => {
    expect(invoiceRow(invoice(), TODAY)).toEqual({
      id: "i1",
      number: "FAC-2026-0000012",
      customer: null,
      // Tunis day of a late UTC instant.
      issuedOn: "2026-11-01",
      issuedAt: "2026-10-31T23:30:00Z",
      dueOn: null,
      daysLate: null,
      totalMillimes: 1638000,
      dueMillimes: 1180000,
      settlement: ["unpaid"],
      late: false,
      elFatoora: null,
    });
  });
  it("counts the days late from due_on to today in Tunis", () => {
    const row = invoiceRow(invoice({ due_on: "2026-10-31", overdue: true }), TODAY);
    expect(row.daysLate).toBe(34);
    expect(row.late).toBe(true);
  });
  it("is late only when the API says overdue, whatever the date", () => {
    for (const over of [{ due_on: "2026-10-31" }, { due_on: "2026-10-31", overdue: false }]) {
      const row = invoiceRow(invoice(over), TODAY);
      expect([row.late, row.daysLate, row.settlement]).toEqual([false, null, ["unpaid"]]);
    }
    const noDate = invoiceRow(invoice({ overdue: true, due_on: null }), TODAY);
    expect([noDate.late, noDate.daysLate]).toEqual([true, null]);
  });
  it("replaces To pay by Late, and keeps Partly paid beside it", () => {
    const late = { overdue: true, due_on: "2026-12-01" };
    expect(invoiceRow(invoice(late), TODAY).settlement).toEqual(["late"]);
    expect(invoiceRow(invoice({ ...late, status: "partial" }), TODAY).settlement).toEqual([
      "partial",
      "late",
    ]);
    expect(invoiceRow(invoice({ status: "paid" }), TODAY).settlement).toEqual(["paid"]);
  });
  it("carries the customer name and the El Fatoora state", () => {
    const row = invoiceRow(
      invoice({ customer_name: "Maison Rim", el_fatoora_status: "queued" }),
      TODAY,
    );
    expect([row.customer, row.elFatoora]).toEqual(["Maison Rim", "queued"]);
  });
});
