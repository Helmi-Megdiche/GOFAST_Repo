import type { components, paths } from "@fastgo/contract";
import {
  EXPENSE_MAX_MILLIMES,
  expenseNeedsVehicle,
  millimesInputText,
  parseMillimes,
  type FleetExpenseCategory,
} from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { failureOf, type Failure } from "./answers";
import type { ApiClient } from "./api";
import type { PaymentMethod } from "./payments-filters";
import {
  formatKm,
  litresText,
  orNull,
  parseKm,
  parseLitres,
  sendFleet,
  type FleetErrors,
} from "./fleet-write";

// GES-07 (A27, tab Dépenses): the expenses of the fleet. Money is integer millimes; the total comes from the API.

export type FleetExpense = components["schemas"]["FleetExpense"];
export type ExpenseCreate = components["schemas"]["FleetExpenseCreate"];
export type ExpenseChange = components["schemas"]["FleetExpenseChange"];
export type ExpenseQuery = NonNullable<paths["/v1/fleet-expenses"]["get"]["parameters"]["query"]>;

export type ExpensesAnswer =
  | {
      status: "ok";
      items: FleetExpense[];
      nextCursor: string | null;
      totalMillimes: number;
      count: number;
    }
  | { status: "rejected" }
  | Failure;

export async function fetchExpenses(
  client: ApiClient,
  query: ExpenseQuery,
  cursor?: string,
): Promise<ExpensesAnswer> {
  try {
    const { data, response } = await client.GET("/v1/fleet-expenses", {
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

export type ExpenseForm = {
  category: FleetExpenseCategory | "";
  spent_on: string;
  amount_millimes: string;
  vehicle_id: string;
  payment_method: PaymentMethod | "";
  fuel_ml: string;
  mileage_km: string;
  supplier: string;
  note: string;
};

export const EMPTY_EXPENSE: ExpenseForm = {
  category: "",
  spent_on: "",
  amount_millimes: "",
  vehicle_id: "",
  payment_method: "",
  fuel_ml: "",
  mileage_km: "",
  supplier: "",
  note: "",
};

export const expenseForm = (e: FleetExpense, locale: Locale): ExpenseForm => ({
  category: e.category,
  spent_on: e.spent_on,
  amount_millimes: millimesInputText(e.amount_millimes, locale),
  vehicle_id: e.vehicle?.id ?? "",
  payment_method: e.payment_method,
  fuel_ml: e.fuel_ml === null ? "" : litresText(e.fuel_ml, locale),
  mileage_km: e.mileage_km === null ? "" : formatKm(e.mileage_km, locale),
  supplier: e.supplier ?? "",
  note: e.note ?? "",
});

export const EXPENSE_FIELDS = Object.keys(EMPTY_EXPENSE);

/** Litres are kept only for fuel, the km only with a vehicle. */
export function expenseBody(
  form: ExpenseForm,
  locale: Locale,
  today: string,
): { body: ExpenseCreate } | { errors: FleetErrors } {
  const errors: FleetErrors = {};
  const { category, payment_method } = form;
  if (!category) errors.category = "categoryRequired";
  if (!payment_method) errors.payment_method = "methodRequired";
  if (!form.spent_on) errors.spent_on = "dayRequired";
  else if (form.spent_on > today) errors.spent_on = "futureDate";
  const amount = parseMillimes(form.amount_millimes, locale);
  const millimes = amount.ok ? amount.millimes : null;
  if (millimes === null || millimes < 1 || millimes > EXPENSE_MAX_MILLIMES)
    errors.amount_millimes = "amountInvalid";
  if (category && expenseNeedsVehicle(category) && !form.vehicle_id)
    errors.vehicle_id = "vehicleRequired";
  let fuel_ml: number | null = null;
  if (category === "fuel" && form.fuel_ml.trim()) {
    fuel_ml = parseLitres(form.fuel_ml);
    if (fuel_ml === null) errors.fuel_ml = "litresInvalid";
  }
  let mileage_km: number | null = null;
  if (form.vehicle_id && form.mileage_km.trim()) {
    mileage_km = parseKm(form.mileage_km, locale);
    if (mileage_km === null) errors.mileage_km = "kmInvalid";
  }
  if (!category || !payment_method || millimes === null || Object.keys(errors).length)
    return { errors };
  return {
    body: {
      category,
      amount_millimes: millimes,
      spent_on: form.spent_on,
      vehicle_id: form.vehicle_id || null,
      payment_method,
      fuel_ml,
      mileage_km,
      supplier: orNull(form.supplier),
      note: orNull(form.note),
    },
  };
}

export const createExpense = (client: ApiClient, body: ExpenseCreate, key: string) =>
  sendFleet(
    () =>
      client.POST("/v1/fleet-expenses", { params: { header: { "Idempotency-Key": key } }, body }),
    EXPENSE_FIELDS,
  );

export const updateExpense = (client: ApiClient, id: string, body: ExpenseChange) =>
  sendFleet(
    () => client.PATCH("/v1/fleet-expenses/{id}", { params: { path: { id } }, body }),
    EXPENSE_FIELDS,
  );

/** XA10: the one change a closed month takes. A refusal of anything else is said for the whole dialog. */
export const correctMileage = (client: ApiClient, id: string, mileage_km: number | null) =>
  sendFleet(
    () =>
      client.PATCH("/v1/fleet-expenses/{id}", { params: { path: { id } }, body: { mileage_km } }),
    ["mileage_km"],
  );

export const removeExpense = (client: ApiClient, id: string) =>
  sendFleet(() => client.DELETE("/v1/fleet-expenses/{id}", { params: { path: { id } } }), []);
