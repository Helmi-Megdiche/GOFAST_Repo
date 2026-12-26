import { describe, expect, it } from "vitest";
import { refusalOf } from "./fleet-write";
import { canOpen } from "./nav";
import {
  EMPTY_PURCHASE,
  PURCHASE_FIELDS,
  parsePurchaseFilters,
  purchaseBody,
  purchaseChanges,
  purchaseForm,
  purchaseQuery,
  purchaseSearch,
  attachesPurchaseFiles,
  readsPurchases,
  writesPurchases,
  type Purchase,
} from "./purchases";

// GES-10: who opens the purchases, the address, what is typed, the bodies and the refusals. Today is fixed.

const TODAY = "2026-12-24";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

const form = {
  ...EMPTY_PURCHASE,
  supplier: " Garage Ben Salah ",
  bought_on: "2026-12-20",
  amount_millimes: "1 240,500",
};

const purchase: Purchase = {
  id: A,
  supplier: "Garage Ben Salah",
  reference: null,
  bought_on: "2026-12-20",
  amount_millimes: 1_240_500,
  note: null,
  expenses: [
    {
      id: B,
      category: "fuel",
      amount_millimes: 1,
      spent_on: "2026-12-19",
      vehicle: null,
      supplier: null,
    },
  ],
  expenses_total_millimes: 1,
  documents: [],
  editable: true,
  entered_by: { id: "u1", name: "Nadia B." },
  entered_at: "2026-12-20T10:00:00Z",
};

describe("GES-10 supplier purchases", () => {
  it("DR02: four roles read, the accountant alone writes", () => {
    for (const role of ["management", "operations", "accountant", "admin"] as const) {
      expect(readsPurchases(role)).toBe(true);
      expect(canOpen(role, "achats")).toBe(true);
      expect(writesPurchases(role)).toBe(role === "accountant");
    }
    for (const role of ["agent", "logistics", "customer_service", "cashier"] as const) {
      expect(readsPurchases(role)).toBe(false);
      expect(canOpen(role, "achats")).toBe(false);
    }
  });

  it("GES-10 DR31: the accountant and the admin attach a file, the other readers only open it", () => {
    for (const role of ["management", "operations", "accountant", "admin"] as const)
      expect(attachesPurchaseFiles(role)).toBe(role === "accountant" || role === "admin");
  });

  it("keeps the filters in the address and drops bad values", () => {
    const address = "q=agil&du=2026-12-01&au=2026-12-31";
    const filters = parsePurchaseFilters(new URLSearchParams(address));
    expect(purchaseSearch(filters)).toBe(address);
    expect(purchaseQuery(filters)).toEqual({ q: "agil", from: "2026-12-01", to: "2026-12-31" });
    expect(parsePurchaseFilters(new URLSearchParams("du=2026-02-30&q=+"))).toEqual({
      q: "",
      from: "",
      to: "",
    });
  });

  it("builds the body in millimes, trimmed, with the ids sorted", () => {
    expect(purchaseBody(form, [B, A], "fr", TODAY)).toEqual({
      body: {
        supplier: "Garage Ben Salah",
        reference: null,
        bought_on: "2026-12-20",
        amount_millimes: 1_240_500,
        note: null,
        expense_ids: [A, B],
      },
    });
  });

  it("says each missing or bad field", () => {
    expect(purchaseBody(EMPTY_PURCHASE, [], "fr", TODAY)).toEqual({
      errors: {
        supplier: "supplierRequired",
        bought_on: "dayRequired",
        amount_millimes: "amountInvalid",
      },
    });
    const many = Array.from({ length: 101 }, (_, i) => String(i));
    expect(
      purchaseBody({ ...form, bought_on: "2026-12-25", amount_millimes: "0" }, many, "fr", TODAY),
    ).toEqual({
      errors: {
        bought_on: "futureDate",
        amount_millimes: "amountInvalid",
        expense_ids: "tooManyExpenses",
      },
    });
  });

  it("sends only what changed, the expenses one by one; every field after a lost answer", () => {
    const made = (
      next: Partial<typeof form>,
      ids: string[],
      removed: string[] = [],
      all = false,
    ) => {
      const result = purchaseBody({ ...purchaseForm(purchase, "fr"), ...next }, ids, "fr", TODAY);
      if (!("body" in result)) throw new Error("refused");
      return purchaseChanges(purchase, result.body, removed, all);
    };
    expect(made({}, [])).toBeNull();
    expect(made({ note: "Pneus" }, [])).toEqual({ note: "Pneus" });
    expect(made({}, [], [B, A])).toEqual({ remove_expense_ids: [A, B] });
    expect(made({}, [B, A])).toEqual({ add_expense_ids: [A, B] });
    expect(made({}, [], [], true)).toEqual({
      supplier: purchase.supplier,
      reference: purchase.reference,
      bought_on: purchase.bought_on,
      amount_millimes: purchase.amount_millimes,
      note: purchase.note,
    });
  });

  it("puts each refusal at its field, and a closed month on removal on the dialog", () => {
    const said = (status: number, name: string, reason: string, shown = PURCHASE_FIELDS) =>
      refusalOf(status, { error: { fields: [{ name, reason }] } }, shown);
    for (const [name, reason] of [
      ["bought_on", "futureDate"],
      ["bought_on", "monthClosed"],
      ["reference", "referenceTaken"],
      ["expense_ids", "expenseNotFound"],
      ["expense_ids", "expenseTaken"],
    ] as const)
      expect(said(422, name, reason)).toMatchObject({ errors: { [name]: reason }, form: null });
    expect(said(409, "id", "monthClosed", [])).toMatchObject({ form: "monthClosed" });
  });
});
