import { describe, expect, it } from "vitest";
import {
  creditNoteQuery,
  filtersToSearch,
  invoiceQuery,
  parseInvoiceFilters,
  withCredit,
  withNumber,
  withView,
} from "./invoices-filters";
import { parsePaymentFilters, paymentFiltersToSearch, paymentQuery } from "./payments-filters";

const parse = (s: string) => parseInvoiceFilters(new URLSearchParams(s));

describe("A19 filters in the address", () => {
  it("defaults to every invoice, and ignores unknown values", () => {
    expect(parse("")).toEqual({ view: "all", number: "", credit: null });
    expect(parse("vue=zzz&avoir=zzz")).toEqual({ view: "all", number: "", credit: null });
  });
  it("FIN-07: Non réglées asks unpaid and partial, Réglées asks paid", () => {
    expect(invoiceQuery(parse("vue=unpaid"))).toEqual({ status: ["unpaid", "partial"] });
    expect(invoiceQuery(parse("vue=paid"))).toEqual({ status: ["paid"] });
    expect(invoiceQuery(parse(""))).toEqual({});
  });
  it("sends the number only when it is a whole FAC-AAAA-NNNNNNN", () => {
    expect(invoiceQuery(parse("numero=fac-2026-0000012"))).toEqual({ number: "FAC-2026-0000012" });
    expect(invoiceQuery(parse("numero=FAC-2026-12"))).toEqual({});
    expect(parse("numero=FAC-2026-12").number).toBe("FAC-2026-12");
  });
  it("the credit chip carries a sub-filter of its own", () => {
    expect(creditNoteQuery(parse("vue=credit&avoir=approved"))).toEqual({ status: ["approved"] });
    expect(creditNoteQuery(parse("vue=credit"))).toEqual({});
  });
  it("writes the address back, defaults left out, and a chip clears the sub-filters", () => {
    expect(filtersToSearch(parse(""))).toBe("");
    expect(filtersToSearch(withNumber(parse(""), " fac-2026-0000012 "))).toBe(
      "numero=FAC-2026-0000012",
    );
    const credit = withCredit(withView(parse("numero=FAC-2026-0000012"), "credit"), "issued");
    expect(filtersToSearch(credit)).toBe("vue=credit&avoir=issued");
    expect(filtersToSearch(withView(credit, "unpaid"))).toBe("vue=unpaid");
  });
});

describe("FIN-03 FIN-07 RA17 the TTN and late chips", () => {
  it("send el_fatoora_status or overdue, keep the number field and survive a round trip", () => {
    expect(invoiceQuery(parse("vue=ttn"))).toEqual({ el_fatoora_status: ["queued"] });
    expect(invoiceQuery(parse("vue=ttnRefused"))).toEqual({ el_fatoora_status: ["rejected"] });
    expect(invoiceQuery(parse("vue=late"))).toEqual({ overdue: true });
    for (const view of ["ttn", "ttnRefused", "late"] as const) {
      expect(parse(`vue=${view}`).view).toBe(view);
      expect(filtersToSearch(withView(parse("numero=FAC-2026-0000012"), view))).toBe(
        `vue=${view}&numero=FAC-2026-0000012`,
      );
    }
  });
});

describe("FIN-02 the drafts chip", () => {
  it("is in the address as vue=draft, without a number filter", () => {
    expect(parse("vue=draft").view).toBe("draft");
    const drafts = withView(parse("numero=FAC-2026-0000012"), "draft");
    expect(filtersToSearch(drafts)).toBe("vue=draft");
    expect(filtersToSearch(parse("vue=draft&numero=FAC-2026-0000012"))).toBe("vue=draft");
  });
});

describe("A21 filters in the address", () => {
  it("reads the mode and the invoice number the form is prefilled with", () => {
    const f = parsePaymentFilters(new URLSearchParams("mode=check&facture=fac-2026-0000012"));
    expect(f).toEqual({ method: "check", invoice: "FAC-2026-0000012" });
    expect(paymentQuery(f)).toEqual({ method: "check" });
    expect(paymentFiltersToSearch(f)).toBe("mode=check&facture=FAC-2026-0000012");
    expect(parsePaymentFilters(new URLSearchParams("mode=bitcoin")).method).toBeNull();
    expect(paymentQuery({ method: null, invoice: "" })).toEqual({});
  });
});
