import { describe, expect, it } from "vitest";
import { BACKOFFICE_ROLES } from "@fastgo/domain";
import {
  balanceQuery,
  booksSearch,
  canReadBooks,
  journalQuery,
  ledgerQuery,
  parseBooksFilters,
  sourceLabel,
  type AccountingSource,
} from "./accounting-books";

const TODAY = "2026-11-18";
const parse = (search: string) => parseBooksFilters(new URLSearchParams(search), TODAY);
const source = (over: Partial<AccountingSource>): AccountingSource => ({
  kind: "invoice",
  reference: null,
  document_number: null,
  party: null,
  invoice_id: null,
  ...over,
});

describe("GES-05 the address of screen A24", () => {
  it("GES-05 defaults to the journal of the current month and the customers account", () => {
    const filters = parse("");
    expect(filters).toEqual({
      tab: "journal",
      from: "2026-11-01",
      to: TODAY,
      journal: "",
      account: "customers",
    });
    expect(booksSearch(filters, TODAY)).toBe("");
    expect(journalQuery(filters)).toEqual({ from: "2026-11-01", to: TODAY });
    expect(ledgerQuery(filters)).toEqual({ from: "2026-11-01", to: TODAY, account: "customers" });
  });

  it("GES-05 round-trips tab, period, journal and account", () => {
    const search = "onglet=grand-livre&du=2026-10-01&au=2026-10-31&journal=bank&compte=vat";
    const filters = parse(search);
    expect(booksSearch(filters, TODAY)).toBe(search);
    expect(journalQuery(filters)).toEqual({
      from: "2026-10-01",
      to: "2026-10-31",
      journal: "bank",
    });
    expect(ledgerQuery(filters)).toEqual({ from: "2026-10-01", to: "2026-10-31", account: "vat" });
  });

  it("GES-05 ignores an unknown tab, journal or account", () => {
    expect(parse("onglet=bilan&journal=x&compte=y")).toEqual(parse(""));
  });
});

describe("GES-05 the label of an entry", () => {
  it("GES-05 an invoice links its own number", () => {
    const label = sourceLabel(
      source({
        reference: "FAC-2026-0000012",
        document_number: "FAC-2026-0000012",
        invoice_id: "i",
      }),
    );
    expect(label).toMatchObject({
      reference: "FAC-2026-0000012",
      document: null,
      linked: "reference",
    });
  });

  it("GES-05 a payment links the invoice it is about, whatever is null", () => {
    const paid = source({ kind: "payment", document_number: "FAC-2026-0000012", invoice_id: "i" });
    expect(sourceLabel(paid)).toMatchObject({ reference: null, linked: "document" });
    expect(sourceLabel(source({ kind: "cashCount", reference: "RC-1" }))).toMatchObject({
      document: null,
      party: null,
      linked: null,
    });
    expect(sourceLabel(source({ invoice_id: "i" })).linked).toBeNull();
  });
});

describe("DR02 GES-05 who reads the books", () => {
  it("DR02 management, operations, accountant and admin only", () => {
    expect(BACKOFFICE_ROLES.filter(canReadBooks).sort()).toEqual(
      ["accountant", "admin", "management", "operations"].sort(),
    );
  });
});

describe("GES-05 the trial balance tab", () => {
  it("GES-05 is in the address and sends the period only", () => {
    const filters = parse("onglet=balance&du=2026-10-01&au=2026-10-31");
    expect(filters.tab).toBe("balance");
    expect(booksSearch(filters, TODAY)).toBe("onglet=balance&du=2026-10-01&au=2026-10-31");
    expect(balanceQuery(filters)).toEqual({ from: "2026-10-01", to: "2026-10-31" });
  });
});
