import { toLatinDigits, MILEAGE_MAX_KM } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { failureOf } from "./answers";

// GES-07: what is typed in the fleet's forms, and what a refused write says. No float: litres and km are read from their digits.

/** The largest fuel quantity of one expense (the contract's FuelMillilitres). */
export const FUEL_MAX_ML = 10_000_000;

/**
 * Litres typed with at most 2 decimals, to integer millilitres. Both separators are read: thousands groups have 3 digits, so they cannot be
 * taken for decimals.
 */
export function parseLitres(input: string): number | null {
  const match = /^(\d{1,5})(?:[.,](\d{1,2}))?$/.exec(toLatinDigits(input).trim());
  if (!match) return null;
  const ml = Number(match[1]) * 1000 + Number((match[2] ?? "").padEnd(2, "0")) * 10;
  return ml >= 1 && ml <= FUEL_MAX_ML ? ml : null;
}

export function litresText(ml: number, locale: Locale): string {
  const centi = String(Math.floor((ml % 1000) / 10)).padStart(2, "0");
  return `${Math.floor(ml / 1000)}${locale === "fr" ? "," : "."}${centi}`;
}

// Digits, or thousands groups as this language writes amounts: spaces in French, commas in English and Arabic.
const GROUPED: Record<Locale, RegExp> = {
  fr: /^(\d+|\d{1,3}( \d{3})+)$/,
  en: /^(\d+|\d{1,3}(,\d{3})+| *\d{1,3}( \d{3})+)$/,
  ar: /^(\d+|\d{1,3}(,\d{3})+|\d{1,3}( \d{3})+)$/,
};

export function parseKm(input: string, locale: Locale): number | null {
  const text = toLatinDigits(input)
    .trim()
    .replace(/[\u00a0\u202f]/g, " ");
  if (!GROUPED[locale].test(text)) return null;
  const km = Number(text.replace(/[ ,]/g, ""));
  return km <= MILEAGE_MAX_KM ? km : null;
}

export const formatKm = (km: number, locale: Locale): string =>
  String(km).replace(/\B(?=(\d{3})+(?!\d))/g, locale === "fr" ? "\u00a0" : ",");

export const orNull = (text: string): string | null => (text.trim() === "" ? null : text.trim());

/** The fields of `after` that differ from `before`, both built by the same function; null when none does. */
export function changedFields<T extends object>(before: T, after: T): Partial<T> | null {
  const changed = Object.entries(after).filter(
    ([name, value]) => value !== (before as Record<string, unknown>)[name],
  );
  return changed.length ? (Object.fromEntries(changed) as Partial<T>) : null;
}

// ---- Refusals -----------------------------------------------------------------------------------------------------------------------

/** The keys of `backoffice.fleet.errors`: what is said under a field or for the whole dialog. */
export type FleetError =
  | "vehicleRequired"
  | "categoryRequired"
  | "methodRequired"
  | "workRequired"
  | "nameRequired"
  | "driverRequired"
  | "dueRequired"
  | "doneDayRequired"
  | "dayRequired"
  | "dateInvalid"
  | "dateIncomplete"
  | "futureDate"
  | "kmInvalid"
  | "amountInvalid"
  | "litresInvalid"
  | "mileageBelowEarlier"
  | "mileageAboveLater"
  | "reasonRequired"
  | "replacementSameDay"
  | "laterReadings"
  | "vehicleNotFound"
  | "driverNotFound"
  | "outOfService"
  | "notUsable"
  | "referenceTaken"
  | "monthClosed"
  | "supplierRequired"
  | "expenseNotFound"
  | "expenseTaken"
  | "tooManyExpenses"
  | "invalid"
  | "form";

export type FleetErrors = Record<string, FleetError | undefined>;

export type FleetFailure =
  | "forbidden"
  | "notFound"
  | "busy"
  | "unavailable"
  /** The connection was cut: the write may have been applied. */
  | "unsure";

export type FleetWrite<T> =
  | { status: "ok"; item: T }
  | { status: "refused"; errors: FleetErrors; form: FleetError | null }
  /** `unauthorized`: the session is read again, nothing is said. */
  | { status: FleetFailure | "unauthorized" };

/** The reasons of a 422 or a 409 that have their own words. */
const REASONS: readonly FleetError[] = [
  "futureDate",
  "monthClosed",
  "mileageBelowEarlier",
  "mileageAboveLater",
  "replacementSameDay",
  "laterReadings",
  "vehicleNotFound",
  "driverNotFound",
  "outOfService",
  "notUsable",
  "referenceTaken",
  "expenseNotFound",
  "expenseTaken",
];

/** What a 400 says on each field. */
const INVALID: Record<string, FleetError> = {
  amount_millimes: "amountInvalid",
  fuel_ml: "litresInvalid",
  km: "kmInvalid",
  due_km: "kmInvalid",
  done_km: "kmInvalid",
  mileage_km: "kmInvalid",
  "replacement.previous_km": "kmInvalid",
  read_on: "dateInvalid",
  due_on: "dateInvalid",
  done_on: "dateInvalid",
  spent_on: "dateInvalid",
  bought_on: "dateInvalid",
};

/** The 400 reasons that say more than "invalid". */
const INVALID_BECAUSE: Record<string, FleetError> = {
  "due_on:required": "dueRequired",
  "done_km:invalid": "doneDayRequired",
  "vehicle_id:required": "vehicleRequired",
};

type ErrorBody = { error?: { fields?: { name: string; reason: string }[] } } | undefined;

/** `shown`: the fields the dialog can say something under. Anything else is said for the whole dialog. */
export function refusalOf(
  status: number,
  body: unknown,
  shown: readonly string[],
): Exclude<FleetWrite<never>, { status: "ok" }> {
  const fields = (body as ErrorBody)?.error?.fields ?? [];
  if (status === 409 && fields.some((f) => f.name === "request" && f.reason === "busy"))
    return { status: "busy" };
  if (status === 400 || status === 409 || status === 422) {
    const errors: FleetErrors = {};
    let form: FleetError | null = fields.length === 0 ? "form" : null;
    for (const { name, reason } of fields) {
      const said =
        status === 400
          ? (INVALID_BECAUSE[`${name}:${reason}`] ?? INVALID[name] ?? "invalid")
          : REASONS.find((r) => r === reason);
      if (said && shown.includes(name)) errors[name] = said;
      else form = said ?? "form";
    }
    return { status: "refused", errors, form };
  }
  if (status === 404) return { status: "notFound" };
  if (status === 502 || status === 504) return { status: "unsure" };
  return { status: failureOf(status) };
}

/** One write. `data` is absent on a 204. */
export async function sendFleet<T>(
  send: () => Promise<{ data?: T; error?: unknown; response: Response }>,
  shown: readonly string[],
): Promise<FleetWrite<T>> {
  try {
    const { data, error, response } = await send();
    if (response.ok) return { status: "ok", item: data as T };
    return refusalOf(response.status, error, shown);
  } catch {
    return { status: "unsure" };
  }
}
