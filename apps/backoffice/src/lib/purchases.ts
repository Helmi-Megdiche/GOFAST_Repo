import type { components, paths } from "@fastgo/contract";
import {
  DOCUMENTS,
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

/** GES-10, DR31: who adds a file to a purchase, in a closed month too. */
export const attachesPurchaseFiles = (role: BackofficeRole): boolean =>
  DOCUMENTS.purchase_document.adders.includes(role);

/** The most expenses added in one save (the contract's PurchaseExpenseIds). */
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

/**
 * What a PATCH sends: the fields that differ (every one with `all`, after a lost answer), the expenses to add (`after.expense_ids`) and to
 * remove. Null when there is nothing to send.
 */
export function purchaseChanges(
  before: Purchase,
  after: PurchaseCreate & { expense_ids: string[] },
  removed: readonly string[],
  all: boolean,
): PurchaseChange | null {
  const { expense_ids: added, ...fields } = after;
  const change: PurchaseChange = Object.fromEntries(
    Object.entries(fields).filter(
      ([name, value]) => all || value !== before[name as keyof typeof fields],
    ),
  );
  if (added.length) change.add_expense_ids = added;
  if (removed.length) change.remove_expense_ids = [...removed].sort();
  return Object.keys(change).length ? change : null;
}

/** Whether no purchase covers this expense and it still exists. Null: it could not be read. */
export async function expenseIsFree(client: ApiClient, id: string): Promise<boolean | null> {
  try {
    const { data, response } = await client.GET("/v1/fleet-expenses/{id}", {
      params: { path: { id } },
    });
    if (data) return data.purchase === null;
    return response.status === 404 ? false : null;
  } catch {
    return null;
  }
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

export async function updatePurchase(client: ApiClient, id: string, body: PurchaseChange) {
  const sent = await sendFleet(
    () => client.PATCH("/v1/supplier-purchases/{id}", { params: { path: { id } }, body }),
    [...PURCHASE_FIELDS, "add_expense_ids"],
  );
  // The form has one list: its error has one name.
  if (sent.status !== "refused" || !sent.errors.add_expense_ids) return sent;
  const { add_expense_ids, ...errors } = sent.errors;
  return { ...sent, errors: { ...errors, expense_ids: add_expense_ids } };
}

export const removePurchase = (client: ApiClient, id: string) =>
  sendFleet(() => client.DELETE("/v1/supplier-purchases/{id}", { params: { path: { id } } }), []);
