import type { components } from "@fastgo/contract";
import {
  normalizePromoCode,
  parseMillimes,
  rightOf,
  toLatinDigits,
  type BackofficeRole,
} from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { listAnswer, sendStep, type ListAnswer, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";

// CMD-10 R204 (XA2, A25 "Codes promo"): operations and admin prepare a code, management approves it, all three can stop it.

export type PromoCode = components["schemas"]["PromoCode"];
export type PromoCodeState = components["schemas"]["PromoCodeState"];
export type PromoCodeCreate = components["schemas"]["PromoCodeCreate"];

export const canPreparePromo = (role: BackofficeRole): boolean => rightOf(role, "DR15") !== "–";
export const canApprovePromo = (role: BackofficeRole): boolean => rightOf(role, "DR17") === "D";
export const canStopPromo = (role: BackofficeRole): boolean =>
  canPreparePromo(role) || canApprovePromo(role);

// ---- The new code form --------------------------------------------------------------------------------------------------------------

/** The texts are what the person typed. */
export type PromoForm = {
  code: string;
  kind: "percent" | "amount";
  percent: string;
  ceiling: string;
  amount: string;
  startsOn: string;
  endsOn: string;
  maxUses: string;
  perCustomer: string;
};

export const emptyPromoForm = (): PromoForm => ({
  code: "",
  kind: "percent",
  percent: "",
  ceiling: "",
  amount: "",
  startsOn: "",
  endsOn: "",
  maxUses: "",
  perCustomer: "1",
});

export type PromoField = Exclude<keyof PromoForm, "kind">;
export type PromoProblem =
  "required" | "format" | "percent" | "amount" | "past" | "beforeStart" | "count" | "aboveTotal";
export type PromoErrors = Partial<Record<PromoField, PromoProblem>>;

/** The technical bound of the contract on the uses. */
export const MAX_USES = 1_000_000;

const wholeNumber = (input: string, max: number): number | null => {
  const text = toLatinDigits(input).trim();
  if (!/^\d{1,7}$/.test(text)) return null;
  const value = Number(text);
  return value >= 1 && value <= max ? value : null;
};

/** An amount above zero in millimes, or null. */
const amountOf = (input: string, locale: Locale): number | null => {
  const parsed = parseMillimes(input, locale);
  return parsed.ok && parsed.millimes !== null && parsed.millimes > 0 ? parsed.millimes : null;
};

/** The checks of the contract, before anything is sent. The server decides again. */
export function parsePromoForm(
  form: PromoForm,
  locale: Locale,
  today: string,
): { ok: true; body: PromoCodeCreate } | { ok: false; errors: PromoErrors } {
  const errors: PromoErrors = {};
  const code = normalizePromoCode(form.code);
  if (form.code.trim() === "") errors.code = "required";
  else if (code === null) errors.code = "format";
  const percent = form.kind === "percent" ? wholeNumber(form.percent, 100) : null;
  const money = amountOf(form.kind === "percent" ? form.ceiling : form.amount, locale);
  if (form.kind === "percent" && percent === null) errors.percent = "percent";
  if (money === null) errors[form.kind === "percent" ? "ceiling" : "amount"] = "amount";
  if (!form.startsOn) errors.startsOn = "required";
  else if (form.startsOn < today) errors.startsOn = "past";
  if (!form.endsOn) errors.endsOn = "required";
  else if (form.endsOn < today) errors.endsOn = "past";
  else if (form.startsOn && form.endsOn < form.startsOn) errors.endsOn = "beforeStart";
  const maxUses = wholeNumber(form.maxUses, MAX_USES);
  const perCustomer = wholeNumber(form.perCustomer, MAX_USES);
  if (maxUses === null) errors.maxUses = "count";
  if (perCustomer === null) errors.perCustomer = "count";
  else if (maxUses !== null && perCustomer > maxUses) errors.perCustomer = "aboveTotal";
  if (
    Object.keys(errors).length > 0 ||
    code === null ||
    money === null ||
    maxUses === null ||
    perCustomer === null
  )
    return { ok: false, errors };
  const shared = {
    code,
    starts_on: form.startsOn,
    ends_on: form.endsOn,
    max_uses: maxUses,
    max_uses_per_customer: perCustomer,
  };
  return {
    ok: true,
    body:
      form.kind === "percent"
        ? { ...shared, kind: "percent", percent: percent!, max_discount_millimes: money }
        : { ...shared, kind: "amount", amount_millimes: money },
  };
}

/** The most the code can cost: total uses times the ceiling (percent) or the amount. Null while one is missing. */
export function maxCost(form: PromoForm, locale: Locale): number | null {
  const uses = wholeNumber(form.maxUses, MAX_USES);
  const unit = amountOf(form.kind === "percent" ? form.ceiling : form.amount, locale);
  if (uses === null || unit === null) return null;
  return Number.isSafeInteger(uses * unit) ? uses * unit : null;
}

// ---- Refusals ---------------------------------------------------------------------------------------------------------------------

/** The refusals that belong to a field of the form: `<field of the API>:<reason>`. */
const FIELD_REFUSALS = {
  "code:codeTaken": "codeTaken",
  "code:invalid": "codeInvalid",
  "starts_on:pastDate": "startsPast",
  "starts_on:invalid": "startsInvalid",
  "ends_on:pastDate": "endsPast",
  "ends_on:invalid": "endsInvalid",
  "percent:invalid": "percentInvalid",
  "max_discount_millimes:invalid": "ceilingInvalid",
  "amount_millimes:invalid": "amountInvalid",
  "max_uses:invalid": "maxUsesInvalid",
  "max_uses_per_customer:invalid": "perCustomerInvalid",
} as const;
type FieldRefusal = (typeof FIELD_REFUSALS)[keyof typeof FIELD_REFUSALS];
/** A key of `backoffice.pricing.promos.errors`. */
export type PromoRefusal =
  | FieldRefusal
  | "notDraft"
  | "alreadyStopped"
  | "sameActor"
  | "forbidden"
  | "notFound"
  | "keyReused"
  | "busy"
  | "invalid";

const FIELDS: Record<FieldRefusal, PromoField> = {
  codeTaken: "code",
  codeInvalid: "code",
  startsPast: "startsOn",
  startsInvalid: "startsOn",
  endsPast: "endsOn",
  endsInvalid: "endsOn",
  percentInvalid: "percent",
  ceilingInvalid: "ceiling",
  amountInvalid: "amount",
  maxUsesInvalid: "maxUses",
  perCustomerInvalid: "perCustomer",
};
export const promoFieldOf = (refusal: PromoRefusal): PromoField | null =>
  Object.hasOwn(FIELDS, refusal) ? FIELDS[refusal as FieldRefusal] : null;

export function promoRefusalOf(status: number, body: unknown): PromoRefusal | null {
  const error = (
    body as { error?: { code?: string; fields?: { name?: string; reason?: string }[] } } | undefined
  )?.error;
  const fields = error?.fields ?? [];
  const reasons = fields.map((f) => f.reason);
  if (status >= 500) return null;
  if (status === 403)
    return error?.code === "SAME_ACTOR" || reasons.includes("preparedBySelf")
      ? "sameActor"
      : "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) {
    if (error?.code === "KEY_REUSED") return "keyReused";
    if (reasons.includes("notDraft")) return "notDraft";
    return reasons.includes("alreadyStopped") ? "alreadyStopped" : "busy";
  }
  if (status !== 400 && status !== 422) return null;
  for (const { name, reason } of fields) {
    const key = `${name}:${reason}`;
    if (Object.hasOwn(FIELD_REFUSALS, key))
      return FIELD_REFUSALS[key as keyof typeof FIELD_REFUSALS];
  }
  return "invalid";
}

// ---- Reads and steps --------------------------------------------------------------------------------------------------------------

export async function fetchPromoCodes(
  client: ApiClient,
  cursor?: string,
): Promise<ListAnswer<PromoCode>> {
  try {
    const { data, response } = await client.GET("/v1/promo-codes", {
      params: { query: cursor ? { cursor } : {} },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export const createPromoCode = (
  client: ApiClient,
  body: PromoCodeCreate,
  key: string,
): Promise<StepAnswerOf<PromoCode, PromoRefusal>> =>
  sendStep(
    () => client.POST("/v1/promo-codes", { params: { header: { "Idempotency-Key": key } }, body }),
    promoRefusalOf,
  );

export const approvePromoCode = (
  client: ApiClient,
  id: string,
  key: string,
): Promise<StepAnswerOf<PromoCode, PromoRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/promo-codes/{id}/approve", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    promoRefusalOf,
  );

export const stopPromoCode = (
  client: ApiClient,
  id: string,
  key: string,
): Promise<StepAnswerOf<PromoCode, PromoRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/promo-codes/{id}/stop", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    promoRefusalOf,
  );
