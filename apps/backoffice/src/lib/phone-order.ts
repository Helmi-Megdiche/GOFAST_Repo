import {
  MAX_PARCELS,
  availableSlots,
  handoverCodeRequired,
  hasAccess,
  normalizePhone,
  parseMillimes,
  toLatinDigits,
  type BackofficeRole,
  type LocatedAddress,
  type PickupWindow,
  type Slot,
} from "@fastgo/domain";
import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";

// BO-04 DR04 (A04): the order taken by phone. One page: find the customer account, fill the pickup, the delivery, the parcels and the
// service, ask the price (POST /v1/quotes), read it to the customer, then create the order for that account (POST /v1/orders with
// `customer_id`). A caller with no verified account first reads an SMS code to the agent (QH1, R102). No price is computed here, and the
// amount sent is the total the quote returned.

type QuoteRequest = components["schemas"]["QuoteRequest"];
export type Quote = components["schemas"]["Quote"];
type OrderCreate = components["schemas"]["OrderCreate"];
type ServiceCode = components["schemas"]["ServiceCatalog"]["offers"][number]["code"];
type ParcelTypeCode = components["schemas"]["ServiceCatalog"]["parcel_types"][number]["code"];
type PaymentMode = OrderCreate["payment_mode"];
type SmsLocale = "fr" | "ar" | "en";
export type CustomerKind = components["schemas"]["CustomerLookup"]["kind"];

/** DR04: Ops, Agt and Adm create an order by phone (the API's x-roles for createOrder with `customer_id` are the same three). */
export const canCreateOrder = (role: BackofficeRole): boolean => hasAccess(role, ["DR04"]);

/**
 * PROVISIONAL. A back-office copy of the web's example pickup windows (apps/web/src/lib/data/fixtures/slots.ts, same values): GOFAST has
 * not given its hours (reponses-gofast.md), and the API has no route that lists the windows. Replace both when it does.
 */
export const PICKUP_WINDOWS: PickupWindow[] = [
  { dayOffset: 0, start: "09:00", end: "11:00" },
  { dayOffset: 0, start: "11:00", end: "13:00" },
  { dayOffset: 0, start: "14:00", end: "16:00" },
  { dayOffset: 0, start: "16:00", end: "18:00" },
  { dayOffset: 1, start: "09:00", end: "11:00" },
  { dayOffset: 1, start: "11:00", end: "13:00" },
  { dayOffset: 1, start: "14:00", end: "16:00" },
  { dayOffset: 1, start: "16:00", end: "18:00" },
];

/** The windows that have not started at `now` (a past window is never offered). */
export const slotOptions = (now: number): Slot[] => availableSlots(now, PICKUP_WINDOWS);

export type PartyForm = { name: string; address: LocatedAddress; landmark: string };
export const emptyAddress = (): LocatedAddress => ({
  text: "",
  confirmed: false,
  pin: null,
  zone: null,
});
export type PhoneOrderForm = {
  sender: PartyForm & { slotId: string };
  recipient: PartyForm & { phone: string; instructions: string; smsLocale: SmsLocale };
  parcelType: ParcelTypeCode | "";
  /** The number of parcels as typed, and one weight (kg) and one COD amount (TND) for each of them. */
  count: string;
  weights: string[];
  cod: string[];
  content: string;
  fragile: boolean;
  packaging: boolean;
  declaredValue: string;
  service: ServiceCode | "";
  deliverySlotId: string;
  payment: PaymentMode | "";
  /** R607: the id of the quote whose total the freight box was ticked for. It counts for that quote only (RV-05). */
  freightQuoteId: string | null;
  termsAccepted: boolean;
  /** CMD-10: the code the price is asked with, normalised; "" for none. Set once a quote accepted it. */
  promoCode: string;
};

export const emptyForm = (senderName: string): PhoneOrderForm => ({
  sender: { name: senderName, address: emptyAddress(), landmark: "", slotId: "" },
  recipient: {
    name: "",
    phone: "",
    address: emptyAddress(),
    landmark: "",
    instructions: "",
    smsLocale: "fr",
  },
  parcelType: "",
  count: "1",
  weights: [""],
  cod: [""],
  content: "",
  fragile: false,
  packaging: false,
  declaredValue: "",
  service: "",
  deliverySlotId: "",
  payment: "",
  freightQuoteId: null,
  termsAccepted: false,
  promoCode: "",
});

/** 1 to MAX_PARCELS parcels (the API's setting decides: `tooManyParcels`). Latin or Arabic-Indic digits. */
export function parseCount(input: string): number | null {
  const text = toLatinDigits(input).trim();
  if (!/^\d{1,2}$/.test(text)) return null;
  const value = Number(text);
  return value >= 1 && value <= MAX_PARCELS ? value : null;
}

/** "2" or "2,5" kg (one decimal at most, as the web) to whole grams, without a float. */
export function parseWeightG(input: string): number | null {
  const match = /^(\d{1,3})(?:\.(\d))?$/.exec(toLatinDigits(input).trim().replace(",", "."));
  if (!match) return null;
  const grams = Number(match[1]) * 1000 + Number(match[2] ?? "0") * 100;
  return grams > 0 ? grams : null;
}

/** The count was typed: one weight and one COD entry for each parcel, what was typed kept. A count that is not usable changes nothing else. */
export function setCount(form: PhoneOrderForm, count: string): PhoneOrderForm {
  const n = parseCount(count);
  if (n === null) return { ...form, count };
  const fit = (list: string[]) => Array.from({ length: n }, (_, i) => list[i] ?? "");
  return { ...form, count, weights: fit(form.weights), cod: fit(form.cod) };
}

/** Codes of `forms.errors.<code>` (fr, ar, en). */
export type Code =
  | "required"
  | "phoneInvalid"
  | "slotRequired"
  | "slotPast"
  | "parcelTypeRequired"
  | "countInvalid"
  | "weightInvalid"
  | "declaredValueInvalid"
  | "serviceRequired"
  | "paymentRequired"
  | "termsRequired"
  | "freightPayerRequired";
/** Field name to code. Weights are `weight:<i>`, COD amounts `cod:<i>`. */
export type Problems = Record<string, Code>;

type Context = {
  kind: CustomerKind;
  locale: Locale;
  slots: Slot[];
  /** The quote on screen, if any: the freight terms are for that one. */
  quote?: Pick<Quote, "id" | "total_millimes"> | null;
};

/** What is missing before the order can be sent. The price fields alone decide the quote (`quoteRequest`). */
export function problems(form: PhoneOrderForm, ctx: Context): Problems {
  const found: Problems = {};
  const need = (field: string, value: string) => {
    if (value.trim() === "") found[field] = "required";
  };
  need("senderName", form.sender.name);
  need("senderAddress", form.sender.address.text);
  if (!located(form.sender.address)) found.senderZone = "required";
  if (form.sender.slotId === "") found.senderSlot = "slotRequired";
  else if (!ctx.slots.some((slot) => slot.id === form.sender.slotId)) found.senderSlot = "slotPast";
  need("recipientName", form.recipient.name);
  if (normalizePhone(form.recipient.phone) === null) found.recipientPhone = "phoneInvalid";
  need("recipientAddress", form.recipient.address.text);
  if (!located(form.recipient.address)) found.recipientZone = "required";
  if (form.parcelType === "") found.parcelType = "parcelTypeRequired";
  const n = parseCount(form.count);
  if (n === null) found.count = "countInvalid";
  else
    for (let i = 0; i < n; i++) {
      if (parseWeightG(form.weights[i] ?? "") === null) found[`weight:${i}`] = "weightInvalid";
      if (ctx.kind === "merchant" && !parseMillimes(form.cod[i] ?? "", ctx.locale).ok)
        found[`cod:${i}`] = "declaredValueInvalid";
    }
  need("content", form.content);
  if (!parseMillimes(form.declaredValue, ctx.locale).ok)
    found.declaredValue = "declaredValueInvalid";
  if (form.service === "") found.service = "serviceRequired";
  else if (form.service === "scheduled") {
    if (form.deliverySlotId === "") found.deliverySlot = "slotRequired";
    else if (!ctx.slots.some((slot) => slot.id === form.deliverySlotId))
      found.deliverySlot = "slotPast";
  }
  if (form.payment === "" || (form.payment === "account" && ctx.kind !== "merchant"))
    found.payment = "paymentRequired";
  else if (
    form.payment === "cashDelivery" &&
    (ctx.quote == null || form.freightQuoteId !== ctx.quote.id)
  )
    found.freight = "freightPayerRequired";
  if (!form.termsAccepted) found.terms = "termsRequired";
  return found;
}

/** A pin or a délégation: with a pin, the server takes the zone from it (R201). */
const located = ({ pin, zoneId }: LocatedAddress) => pin !== null || Boolean(zoneId);

/** The pin when there is one (it reaches the driver), else the délégation; never both, as the website. */
const address = ({ address: { text, pin, zoneId }, landmark }: PartyForm) => ({
  text: text.trim(),
  landmark: landmark.trim(),
  ...(pin ? { pin } : { zone_id: zoneId! }),
});

/** The weight of each parcel in grams, or null while one is missing or unreadable (or the count is). */
function weightsG(form: PhoneOrderForm): number[] | null {
  const n = parseCount(form.count);
  if (n === null) return null;
  const grams = Array.from({ length: n }, (_, i) => parseWeightG(form.weights[i] ?? ""));
  return grams.every((value): value is number => value !== null) ? grams : null;
}

/** The body of POST /v1/quotes, or null while a field that sets the price is missing. */
export function quoteRequest(
  form: PhoneOrderForm,
  locale: Locale,
  slots: Slot[],
  customerId?: string,
): QuoteRequest | null {
  const grams = weightsG(form);
  const pickup = slotWindow(slots, form.sender.slotId);
  const declared = parseMillimes(form.declaredValue, locale);
  if (
    grams === null ||
    !declared.ok ||
    form.service === "" ||
    form.parcelType === "" ||
    form.sender.address.text.trim() === "" ||
    form.recipient.address.text.trim() === "" ||
    !located(form.sender.address) ||
    !located(form.recipient.address)
  )
    return null;
  return {
    service: form.service,
    parcel_type: form.parcelType,
    parcels: grams.map((weight_g) => ({ weight_g })),
    packaging: form.packaging,
    fragile: form.fragile,
    declared_value_millimes: declared.millimes,
    departure: address(form.sender),
    arrival: address(form.recipient),
    // R207: the night surcharge is decided by the pickup slot, so it is part of what is asked.
    ...(pickup ? { pickup_start_at: pickup.start_at } : {}),
    // R206: the price is the customer's (the grid of its company's contract), so the customer is part of what is asked.
    ...(customerId ? { customer_id: customerId } : {}),
    // CMD-10: every quote of this order sends the code, so a new price keeps the discount.
    ...(form.promoCode ? { promo_code: form.promoCode } : {}),
  };
}

/** What a quote was asked for. A quote is kept only while this is the same: any change of a priced field clears it. */
export const quoteKey = (
  form: PhoneOrderForm,
  locale: Locale,
  slots: Slot[],
  customerId?: string,
): string | null => {
  const request = quoteRequest(form, locale, slots, customerId);
  return request === null ? null : JSON.stringify(request);
};

export type CodeReason = { kind: "cod" } | { kind: "value"; thresholdMillimes: number };

/**
 * D8 (R309): why the recipient will be asked for a code at handover, or null. The threshold is the one of the quote on screen. An amount
 * to collect (a merchant's) is said before the declared value.
 */
export function codeReason(
  form: PhoneOrderForm,
  kind: CustomerKind,
  quote: Pick<Quote, "code_value_threshold_millimes">,
  locale: Locale,
): CodeReason | null {
  const amount = (text: string) => {
    const parsed = parseMillimes(text, locale);
    return parsed.ok ? parsed.millimes : null;
  };
  const threshold = quote.code_value_threshold_millimes;
  const cod =
    kind === "merchant" &&
    form.cod.slice(0, parseCount(form.count) ?? 0).some((text) => (amount(text) ?? 0) > 0);
  const required = handoverCodeRequired(
    { fragile: form.fragile, codMillimes: cod ? 1 : null },
    { totalDeclaredValueMillimes: amount(form.declaredValue), strongerProofRequested: false },
    threshold,
  );
  if (!required) return null;
  return cod ? { kind: "cod" } : { kind: "value", thresholdMillimes: threshold! };
}

type Catalog = components["schemas"]["ServiceCatalog"];
export type CatalogAnswer = { status: "ok"; catalog: Catalog } | Failure;

/**
 * GET /v1/services (public): the délégations of the pickers, the parcel types and the offers. Nothing here is a price. With `customerId`
 * (R206), the offers are those of the grid that prices this customer's orders.
 */
export async function fetchCatalog(client: ApiClient, customerId?: string): Promise<CatalogAnswer> {
  try {
    const { data, response } = await client.GET("/v1/services", {
      cache: "no-store",
      ...(customerId ? { params: { query: { customer_id: customerId } } } : {}),
    });
    if (response.ok && data) return { status: "ok", catalog: data };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** The délégations as options: the name in the language of the page and its governorate, sorted in that language. */
export function zoneOptions(
  zones: Catalog["zones"],
  locale: Locale,
  /** The catalog's `zoneLabel` (RV-13): the separator is the language's own. */
  join: (name: string, governorate: string) => string,
): { id: string; label: string }[] {
  const collator = new Intl.Collator(locale);
  return zones
    .map((zone) => {
      const [name, governorate] =
        locale === "ar"
          ? [zone.name_ar, zone.governorate_ar]
          : locale === "en"
            ? [zone.name_en, zone.governorate_en]
            : [zone.name, zone.governorate];
      return { id: zone.id, label: join(name, governorate) };
    })
    .sort((a, b) => collator.compare(a.label, b.label));
}

export type Customer = { id: string; kind: CustomerKind; name: string; phone: string };

const slotWindow = (slots: Slot[], id: string) => {
  const slot = slots.find((candidate) => candidate.id === id);
  return slot ? { start_at: slot.startUtc, end_at: slot.endUtc } : null;
};

/**
 * The body of POST /v1/orders for the customer account (R102: the sender's phone is the account's own, and no `phone_check_id`: staff
 * bring no SMS proof). `accepted_total_millimes` is the total of the quote read to the customer. Null while the form has a problem.
 */
export function orderBody(
  form: PhoneOrderForm,
  quote: Pick<Quote, "id" | "total_millimes">,
  customer: Customer,
  locale: Locale,
  slots: Slot[],
): OrderCreate | null {
  const ctx = { kind: customer.kind, locale, slots, quote };
  const request = quoteRequest(form, locale, slots);
  const recipientPhone = normalizePhone(form.recipient.phone);
  const pickup = slotWindow(slots, form.sender.slotId);
  const delivery = form.service === "scheduled" ? slotWindow(slots, form.deliverySlotId) : null;
  if (
    Object.keys(problems(form, ctx)).length > 0 ||
    request === null ||
    recipientPhone === null ||
    pickup === null ||
    form.payment === "" ||
    (form.service === "scheduled" && delivery === null)
  )
    return null;
  const cod =
    customer.kind === "merchant"
      ? request.parcels.map((_, i) => {
          const parsed = parseMillimes(form.cod[i] ?? "", locale);
          return parsed.ok ? (parsed.millimes ?? 0) : 0;
        })
      : [];
  return {
    quote_id: quote.id,
    accepted_total_millimes: quote.total_millimes,
    customer_id: customer.id,
    sender: {
      name: form.sender.name.trim(),
      phone: customer.phone as OrderCreate["sender"]["phone"],
      address: address(form.sender),
      slot: pickup,
    },
    recipient: {
      name: form.recipient.name.trim(),
      phone: recipientPhone,
      address: address(form.recipient),
      instructions: form.recipient.instructions.trim(),
      sms_locale: form.recipient.smsLocale,
      // The address book is the customer's own: staff do not add to it (the generated type has the default as required).
      save: false,
    },
    parcel: {
      type: request.parcel_type,
      parcels: request.parcels,
      content: form.content.trim(),
      declared_value_millimes: request.declared_value_millimes ?? null,
      fragile: form.fragile,
      packaging: form.packaging,
      ...(cod.some((amount) => amount > 0) ? { cod_millimes: cod } : {}),
    },
    service: { code: request.service, slot: delivery },
    payment_mode: form.payment,
    freight_payer_accepted: form.payment === "cashDelivery" && form.freightQuoteId === quote.id,
    terms_accepted: true,
  };
}

/**
 * R202: one Idempotency-Key and one body for each attempt. While an attempt is pending (its answer was lost or busy, so the order may
 * exist) the same key and the same bytes go again; the screen locks the form, so no other body is ever sent with it.
 */
export type Attempt = { key: string; body: string };
export function nextAttempt(pending: Attempt | null, body: string, makeKey: () => string): Attempt {
  return pending ?? { key: makeKey(), body };
}

/**
 * True when the answer does not tell whether the order was written: a cut, a timeout, a 5xx, a busy 409 (`unavailable`) or KEY_REUSED
 * (`conflict`). The key and the bytes are kept and the form stays locked. On a FIRST send every other answer (201, 400, 401, 403, 404,
 * 410, 422) comes before anything is written, so the key can go. On a RETRY of a lost attempt a 401 or 403 is answered by the guard
 * before the key is looked up: it says nothing about the first request, which may have written the order, so the key and the freeze stay
 * (same approach as `dropsKey` in dispatch.ts).
 */
export const keepsKey = (answer: { status: string }, retry: boolean): boolean =>
  answer.status === "unavailable" ||
  answer.status === "conflict" ||
  (retry && (answer.status === "unauthorized" || answer.status === "forbidden"));

type Failure = { status: "unauthorized" | "forbidden" | "unavailable" };
const failure = (code: number): Failure["status"] =>
  code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable";

type ErrorField = components["schemas"]["FieldError"];
const fieldsOf = (error: unknown): ErrorField[] => {
  const fields = (error as { error?: { fields?: unknown } } | undefined)?.error?.fields;
  return Array.isArray(fields) ? (fields as ErrorField[]) : [];
};

export type CustomerAnswer =
  | { status: "found"; customer: Customer & { phoneVerified: boolean } }
  | { status: "invalidPhone" | "notFound" | "limited" }
  | Failure;

const foundCustomer = (
  data: components["schemas"]["CustomerLookup"],
  phone: string,
): Extract<CustomerAnswer, { status: "found" }> => ({
  status: "found",
  customer: {
    id: data.id,
    kind: data.kind,
    name: data.name,
    phoneVerified: data.phone_verified,
    phone,
  },
});

/**
 * GET /v1/customers?phone= (findCustomer, DR04). The phone is the query of this call only: it is never in the address of the page.
 * One exact match or 404, which is also a closed, staff or driver account. 429: the lookups are limited.
 */
export async function findCustomer(client: ApiClient, input: string): Promise<CustomerAnswer> {
  const phone = normalizePhone(input);
  if (phone === null) return { status: "invalidPhone" };
  try {
    const { data, response } = await client.GET("/v1/customers", {
      params: { query: { phone: phone as `+216${string}` } },
    });
    if (response.ok && data) return foundCustomer(data, phone);
    if (response.status === 404) return { status: "notFound" };
    if (response.status === 429) return { status: "limited" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

const retryAfter = (response: Response): number => {
  const seconds = Number.parseInt(response.headers.get("Retry-After") ?? "", 10);
  // As sign-in does: a minute when the header is missing or unreadable.
  return Number.isFinite(seconds) ? Math.max(1, seconds) : 60;
};

export type CodeSendAnswer =
  | { status: "sent"; resendAt: string }
  | { status: "phoneVerified" | "phoneTaken" }
  | { status: "limited"; seconds: number }
  | Failure;

/** POST /v1/customer-phone-checks: an SMS code to the caller, who reads it to the agent (R102). `phone` is E.164. */
export async function sendCallerCode(
  client: ApiClient,
  phone: string,
  locale: SmsLocale,
): Promise<CodeSendAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/customer-phone-checks", {
      body: { phone: phone as `+216${string}`, locale },
    });
    if (response.ok && data) return { status: "sent", resendAt: data.resend_at };
    if (response.status === 429) return { status: "limited", seconds: retryAfter(response) };
    const reason = response.status === 422 ? fieldsOf(error)[0]?.reason : undefined;
    if (reason === "phoneVerified" || reason === "phoneTaken") return { status: reason };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export type CodeVerifyAnswer =
  | Extract<CustomerAnswer, { status: "found" }>
  | { status: "wrong"; attemptsLeft: number }
  | { status: "expired" | "phoneTaken" }
  | { status: "limited"; seconds: number }
  | Failure;

/** POST /v1/customer-phone-checks/verify: the account of this phone, found or made. `expired` is also "no code waiting". */
export async function verifyCallerCode(
  client: ApiClient,
  phone: string,
  locale: SmsLocale,
  code: string,
): Promise<CodeVerifyAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/customer-phone-checks/verify", {
      body: { phone: phone as `+216${string}`, locale, code },
    });
    if (response.ok && data) return foundCustomer(data, phone);
    if (response.status === 429) return { status: "limited", seconds: retryAfter(response) };
    if (response.status === 422) {
      const field = fieldsOf(error)[0];
      if (field?.reason === "wrong")
        return { status: "wrong", attemptsLeft: field.details?.attempts_left ?? 0 };
      if (field?.reason === "expired" || field?.reason === "noCode") return { status: "expired" };
      if (field?.reason === "phoneTaken") return { status: "phoneTaken" };
    }
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export type QuoteAnswer =
  | { status: "ok"; quote: Quote }
  | { status: "zoneRefused"; sides: { departure?: string; arrival?: string } }
  | { status: "priceUnavailable" | "parcelsRefused" | "limited" | "promoInvalid" }
  /** FE-03: parcels above the weight limit of their type, by position. */
  | { status: "tooHeavy"; parcels: number[] }
  | Failure;

/**
 * POST /v1/quotes (public). The 422 says which side is out of zone, that an offer has no price yet, that the parcels are over a limit or
 * that the promo code cannot be used (CMD-10: one answer for every cause). 429 is also the limit on wrong codes.
 */
export async function requestQuote(client: ApiClient, body: QuoteRequest): Promise<QuoteAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/quotes", { body });
    if (response.ok && data) return { status: "ok", quote: data };
    if (response.status === 429) return { status: "limited" };
    if (response.status !== 422) return { status: failure(response.status) };
    const fields = fieldsOf(error);
    const sides: { departure?: string; arrival?: string } = {};
    for (const { name, reason } of fields) {
      if (
        (name === "departure" || name === "arrival") &&
        (reason === "outOfZone" || reason === "addressUnconfirmed")
      )
        sides[name] = reason;
    }
    if (Object.keys(sides).length > 0) return { status: "zoneRefused", sides };
    if (fields.some((field) => field.reason === "promoInvalid")) return { status: "promoInvalid" };
    if (fields.some((field) => field.reason === "priceUnavailable"))
      return { status: "priceUnavailable" };
    const heavy = fields.filter((field) => field.reason === "tooHeavy");
    if (heavy.length > 0)
      return {
        status: "tooHeavy",
        parcels: heavy.flatMap((field) => {
          const index = /(?:^|\.)parcels\.(\d+)\./.exec(field.name)?.[1];
          return index === undefined ? [] : [Number(index)];
        }),
      };
    if (fields.some((field) => field.reason === "tooManyParcels"))
      return { status: "parcelsRefused" };
    return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

/** Where a refusal of the server is shown. `form` is the page-level message. */
export type RefusalField =
  | "customer"
  | "payment"
  | "cod"
  | "quote"
  | "senderSlot"
  | "deliverySlot"
  | "parcels"
  | "freight"
  | "form";
export type Refusal =
  | "phoneNotVerified"
  | "phoneRequired"
  | "contractRequired"
  | "codMerchantOnly"
  | "quoteChanged"
  | "slotPast"
  | "returnFeeDue"
  | "codAboveCeiling"
  | "tooManyParcels"
  | "tooHeavy"
  | "freightPayerRequired"
  | "accountSuspended"
  | "promoInvalid"
  | "invalid";
export type PlaceAnswer =
  | { status: "created"; id: string }
  | { status: "refused"; problems: Partial<Record<RefusalField, Refusal>> }
  | { status: "quoteExpired" | "customerNotFound" | "conflict" }
  | Failure;

const REFUSALS: Record<string, [RefusalField, Refusal]> = {
  phoneNotVerified: ["customer", "phoneNotVerified"],
  phoneRequired: ["customer", "phoneRequired"],
  accountSuspended: ["customer", "accountSuspended"],
  contractRequired: ["payment", "contractRequired"],
  codMerchantOnly: ["cod", "codMerchantOnly"],
  quoteChanged: ["quote", "quoteChanged"],
  slotInvalid: ["senderSlot", "slotPast"],
  slotPast: ["senderSlot", "slotPast"],
  returnFeeDue: ["payment", "returnFeeDue"],
  codAboveCeiling: ["cod", "codAboveCeiling"],
  tooManyParcels: ["parcels", "tooManyParcels"],
  tooHeavy: ["parcels", "tooHeavy"],
  freightPayerRequired: ["freight", "freightPayerRequired"],
  // The address is not the quoted one: the price is asked again.
  addressMismatch: ["quote", "quoteChanged"],
  // CMD-10: the code of the quote cannot be used any more: it leaves the order and the price is asked again.
  promoInvalid: ["quote", "promoInvalid"],
};

/** The field of a reason: a slot problem is on the pickup or on the delivery slot by the field name the API gives. */
const refusalOf = (name: string, reason: string): [RefusalField, Refusal] =>
  (reason === "slotInvalid" || reason === "slotPast") && name.startsWith("service.")
    ? ["deliverySlot", "slotPast"]
    : (REFUSALS[reason] ?? ["form", "invalid"]);

/**
 * POST /v1/orders with `customer_id` (x-replay: key). 410 is the price that expired (calculate again), 404 the customer account that is
 * gone, 422 a rule with the field it is about. A busy 409 is a retry like a 5xx: the same key and body go again.
 */
export async function placeOrder(
  client: ApiClient,
  body: OrderCreate,
  key: string,
): Promise<PlaceAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/orders", {
      params: { header: { "Idempotency-Key": key } },
      body,
    });
    if (response.ok && data) return { status: "created", id: data.id };
    if (response.status === 410) return { status: "quoteExpired" };
    if (response.status === 404) return { status: "customerNotFound" };
    if (response.status === 409)
      return fieldsOf(error).some((f) => f.name === "request" && f.reason === "busy")
        ? { status: "unavailable" }
        : { status: "conflict" };
    if (response.status === 400 || response.status === 422) {
      const found: Partial<Record<RefusalField, Refusal>> = {};
      for (const { name, reason } of fieldsOf(error)) {
        const [field, refusal] = refusalOf(name, reason);
        found[field] = refusal;
      }
      return {
        status: "refused",
        problems: Object.keys(found).length > 0 ? found : { form: "invalid" },
      };
    }
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}
