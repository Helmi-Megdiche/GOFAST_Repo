import type { components, paths } from "@fastgo/contract";
import {
  PURCHASE_MAX_MILLIMES,
  PURCHASE_READERS,
  PURCHASE_WRITERS,
  millimesInputText,
  parseMillimes,
  type BackofficeRole,
} from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { failureOf, type Failure } from "./answers";
import type { ApiClient } from "./api";
import { dayNumber } from "./dates";
import { orNull, sendFleet, type FleetErrors } from "./fleet-write";

// GES-10: the supplier purchases. Money is integer millimes; the total comes from the API. The fleet expenses a purchase covers are part
// of its amount: the two are never added.

export type Purchase = components["schemas"]["SupplierPurchase"];
export type CoveredExpense = components["schemas"]["SupplierPurchaseExpense"];
export type PurchaseCreate = components["schemas"]["SupplierPurchaseCreate"];
export type PurchaseChange = components["schemas"]["SupplierPurchaseChange"];
export type PurchaseQuery = NonNullable<
  paths["/v1/supplier-purchases"]["get"]["parameters"]["query"]
>;

export const readsPurchases = (role: BackofficeRole): boolean =>
  (PURCHASE_READERS as readonly string[]).includes(role);
export const writesPurchases = (role: BackofficeRole): boolean =>
  (PURCHASE_WRITERS as readonly string[]).includes(role);

/** The largest list of expenses of one purchase (the contract's PurchaseExpenseIds). */
export const PURCHASE_MAX_EXPENSES = 100;
export const PURCHASE_SEARCH_MAX = 80;

// ---- Address ------------------------------------------------------------------------------------------------------------------------

export type PurchaseFilters = { q: string; from: string; to: string };
export const NO_PURCHASE_FILTERS: PurchaseFilters = { q: "", from: "", to: "" };

const day = (value: string | null): string => (value && dayNumber(value) !== null ? value : "");

export const parsePurchaseFilters = (params: URLSearchParams): PurchaseFilters => ({
  q: (params.get("q") ?? "").trim().slice(0, PURCHASE_SEARCH_MAX),
  from: day(params.get("du")),
  to: day(params.get("au")),
});

export function purchaseSearch(f: PurchaseFilters): string {
  const search = new URLSearchParams();
  if (f.q) search.set("q", f.q);
  if (f.from) search.set("du", f.from);
  if (f.to) search.set("au", f.to);
  return search.toString();
}

export const purchaseQuery = (f: PurchaseFilters): PurchaseQuery => ({
  ...(f.q ? { q: f.q } : {}),
  ...(f.from ? { from: f.from } : {}),
  ...(f.to ? { to: f.to } : {}),
});

// ---- Reads --------------------------------------------------------------------------------------------------------------------------

export type PurchasesAnswer =
  | {
      status: "ok";
      items: Purchase[];
      nextCursor: string | null;
      totalMillimes: number;
      count: number;
    }
  | { status: "rejected" }
  | Failure;

export async function fetchPurchases(
  client: ApiClient,
  query: PurchaseQuery,
  cursor?: string,
): Promise<PurchasesAnswer> {
  try {
    const { data, response } = await client.GET("/v1/supplier-purchases", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    if (response.ok && data)
      return {
        status: "ok",
        items: data.items,
        nextCursor: data.next_cursor,
        totalMillimes: data.total_millimes,
        count: data.count,
      };
    if (response.status === 400) return { status: "rejected" };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** Null when it cannot be read. */
export async function fetchPurchase(client: ApiClient, id: string): Promise<Purchase | null> {
  try {
    const { data } = await client.GET("/v1/supplier-purchases/{id}", { params: { path: { id } } });
    return data ?? null;
  } catch {
    return null;
  }
}

// ---- The form -----------------------------------------------------------------------------------------------------------------------

export type PurchaseForm = {
  supplier: string;
  reference: string;
  bought_on: string;
  amount_millimes: string;
  note: string;
};

export const EMPTY_PURCHASE: PurchaseForm = {
  supplier: "",
  reference: "",
  bought_on: "",
  amount_millimes: "",
  note: "",
};

export const purchaseForm = (p: Purchase, locale: Locale): PurchaseForm => ({
  supplier: p.supplier,
  reference: p.reference ?? "",
  bought_on: p.bought_on,
  amount_millimes: millimesInputText(p.amount_millimes, locale),
  note: p.note ?? "",
});

export const PURCHASE_FIELDS = [...Object.keys(EMPTY_PURCHASE), "expense_ids"];

export const purchaseAmount = (input: string, locale: Locale): number | null => {
  const amount = parseMillimes(input, locale);
  return amount.ok &&
    amount.millimes !== null &&
    amount.millimes >= 1 &&
    amount.millimes <= PURCHASE_MAX_MILLIMES
    ? amount.millimes
    : null;
};

/** The ids are sorted: the same choice is the same content, so the same Idempotency-Key. */
export function purchaseBody(
  form: PurchaseForm,
  expenseIds: readonly string[],
  locale: Locale,
  today: string,
): { body: PurchaseCreate & { expense_ids: string[] } } | { errors: FleetErrors } {
  const errors: FleetErrors = {};
  const supplier = form.supplier.trim();
  if (!supplier) errors.supplier = "supplierRequired";
  if (!form.bought_on) errors.bought_on = "dayRequired";
  else if (form.bought_on > today) errors.bought_on = "futureDate";
  const millimes = purchaseAmount(form.amount_millimes, locale);
  if (millimes === null) errors.amount_millimes = "amountInvalid";
  if (expenseIds.length > PURCHASE_MAX_EXPENSES) errors.expense_ids = "tooManyExpenses";
  if (millimes === null || Object.keys(errors).length) return { errors };
  return {
    body: {
      supplier,
      reference: orNull(form.reference),
      bought_on: form.bought_on,
      amount_millimes: millimes,
      note: orNull(form.note),
      expense_ids: [...expenseIds].sort(),
    },
  };
}

/** What a PATCH sends: the fields that differ, the list of expenses when it is not the same choice; null when nothing does. */
export function purchaseChanges(
  before: Purchase,
  covered: readonly CoveredExpense[],
  after: PurchaseCreate & { expense_ids: string[] },
): PurchaseChange | null {
  const was: Record<string, unknown> = {
    supplier: before.supplier,
    reference: before.reference,
    bought_on: before.bought_on,
    amount_millimes: before.amount_millimes,
    note: before.note,
    expense_ids: covered
      .map((e) => e.id)
      .sort()
      .join(),
  };
  const changed = Object.entries(after).filter(
    ([name, value]) => (Array.isArray(value) ? value.join() : value) !== was[name],
  );
  return changed.length ? (Object.fromEntries(changed) as PurchaseChange) : null;
}

export const createPurchase = (client: ApiClient, body: PurchaseCreate, key: string) =>
  sendFleet(
    () =>
      client.POST("/v1/supplier-purchases", {
        params: { header: { "Idempotency-Key": key } },
        body,
      }),
    PURCHASE_FIELDS,
  );

export const updatePurchase = (client: ApiClient, id: string, body: PurchaseChange) =>
  sendFleet(
    () => client.PATCH("/v1/supplier-purchases/{id}", { params: { path: { id } }, body }),
    PURCHASE_FIELDS,
  );

export const removePurchase = (client: ApiClient, id: string) =>
  sendFleet(() => client.DELETE("/v1/supplier-purchases/{id}", { params: { path: { id } } }), []);
