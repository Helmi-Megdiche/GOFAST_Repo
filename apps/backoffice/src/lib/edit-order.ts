import {
  hasAccess,
  inOwnWork,
  normalizePhone,
  parseMillimes,
  type BackofficeRole,
  type Slot,
} from "@fastgo/domain";
import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import type { Order, OrderDetail } from "./orders";
import { parseWeightG, type Code, type Problems } from "./phone-order";

// BO-04 DR06 (the edit screen): change an order before pickup. PATCH /v1/orders/{id} twice, as the API defines it: with `accepted_total_millimes: null`
// it answers the new price and the fields that would change and writes nothing; sent again with that total it writes. Only the fields
// that changed are sent (an address whole, as the API replaces it whole). No price is computed here.
// PROVISIONAL (the order read by A03 does not carry them): landmarks, instructions, SMS language, content, declared value, packaging and
// the two slots start empty, and empty means "unchanged"; nothing can be cleared. The windows are `slotOptions` of A04 (provisional too).
// The parcel count, the customer, the sender's phone, the payment and the COD never change here (the API refuses them or has no field).

type OrderEdit = components["schemas"]["OrderEdit"];
export type OrderEditResult = components["schemas"]["OrderEditResult"];
type ServiceCode = OrderDetail["service"];
type ParcelTypeCode = OrderDetail["parcels"][number]["type"];
type SmsLocale = "fr" | "ar" | "en";
/** The body of a PATCH without its total, which the two steps add. */
export type EditBody = Omit<OrderEdit, "accepted_total_millimes">;

/** DR06: agent, operations, logistics and admin (the API's x-roles for editOrder), while the order is `received` or `confirmed`;
 * logistics only in its own work (`inOwnWork`, the API's rule). */
export const canEdit = (role: BackofficeRole, status: Order["status"]): boolean =>
  (status === "received" || status === "confirmed") &&
  hasAccess(role, ["DR06"]) &&
  inOwnWork(role, status);

type Party = { name: string; address: string; landmark: string; zoneId: string };
export type EditForm = {
  sender: Party & { slotId: string };
  recipient: Party & { phone: string; instructions: string; smsLocale: SmsLocale | "" };
  parcelType: ParcelTypeCode;
  /** One weight (kg, as typed) for each parcel, in the stored order. */
  weights: string[];
  content: string;
  fragile: boolean;
  /** "" keeps the stored value. */
  packaging: "" | "yes" | "no";
  declaredValue: string;
  service: ServiceCode;
  deliverySlotId: string;
};

/** 2500 g -> "2.5", 500 -> "0.5", 2000 -> "2": the text a weight field shows, and parseWeightG reads back. */
const kgText = (grams: number): string => {
  const whole = Math.floor(grams / 1000);
  const rest = String(grams % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  return rest === "" ? String(whole) : `${whole}.${rest}`;
};

const sortedParcels = (order: OrderDetail) => [...order.parcels].sort((a, b) => a.index - b.index);

/** The form as the order is stored: sending it as it is changes nothing. */
export function initialForm(order: OrderDetail): EditForm {
  const parcels = sortedParcels(order);
  return {
    sender: {
      name: order.sender.name ?? "",
      address: order.sender.address ?? "",
      landmark: "",
      zoneId: order.departure.zone_id,
      slotId: "",
    },
    recipient: {
      name: order.recipient.name ?? "",
      phone: order.recipient.phone ?? "",
      address: order.recipient.address ?? "",
      landmark: "",
      zoneId: order.arrival.zone_id,
      instructions: "",
      smsLocale: "",
    },
    parcelType: parcels[0]?.type ?? "small",
    weights: parcels.map((parcel) => kgText(parcel.weight_declared_g)),
    content: "",
    fragile: order.fragile,
    packaging: "",
    declaredValue: "",
    service: order.service,
    deliverySlotId: "",
  };
}

type Context = { order: OrderDetail; locale: Locale; slots: Slot[] };

/** A weight left as stored is read from the order: a stored 550 g has no text that parseWeightG accepts. */
const weightOf = (text: string, index: number, order: OrderDetail): number | null => {
  const parcel = sortedParcels(order)[index];
  if (parcel && text === kgText(parcel.weight_declared_g)) return parcel.weight_declared_g;
  return parseWeightG(text);
};

/** Whether the address group goes: its text or zone changed, or a landmark was typed. */
const addressSent = (party: Party, text: string, zone: string): boolean =>
  party.address.trim() !== text.trim() || party.zoneId !== zone || party.landmark.trim() !== "";

/** What is wrong before anything can be asked. Field names as `problems` of A04 (`weight:<i>`), and the codes of `forms.errors`. */
export function editProblems(form: EditForm, ctx: Context): Problems {
  const { order, locale, slots } = ctx;
  const initial = initialForm(order);
  const found: Problems = {};
  // A field that was empty on the order and still is has nothing to say; one that held a value must not be emptied.
  const need = (field: string, value: string, was: string) => {
    if (value.trim() === "" && was.trim() !== "") found[field] = "required";
  };
  need("senderName", form.sender.name, initial.sender.name);
  need("recipientName", form.recipient.name, initial.recipient.name);
  const parties = [
    ["sender", form.sender, initial.sender],
    ["recipient", form.recipient, initial.recipient],
  ] as const;
  for (const [side, now, was] of parties) {
    if (!addressSent(now, was.address, was.zoneId)) continue;
    const key = side === "sender" ? "senderAddress" : "recipientAddress";
    const zone = side === "sender" ? "senderZone" : "recipientZone";
    if (now.address.trim() === "") found[key] = "required";
    if (now.zoneId === "") found[zone] = "required";
  }
  if (
    form.recipient.phone.trim() !== initial.recipient.phone.trim() &&
    normalizePhone(form.recipient.phone) === null
  )
    found.recipientPhone = form.recipient.phone.trim() === "" ? "required" : "phoneInvalid";
  if (form.sender.slotId !== "" && !slots.some((slot) => slot.id === form.sender.slotId))
    found.senderSlot = "slotPast";
  form.weights.forEach((text, i) => {
    if (weightOf(text, i, order) === null) found[`weight:${i}`] = "weightInvalid";
  });
  if (form.declaredValue.trim() !== "" && !parseMillimes(form.declaredValue, locale).ok)
    found.declaredValue = "declaredValueInvalid";
  if (form.service === "scheduled") {
    if (form.deliverySlotId !== "") {
      if (!slots.some((slot) => slot.id === form.deliverySlotId)) found.deliverySlot = "slotPast";
    } else if (order.service !== "scheduled") found.deliverySlot = "slotRequired";
  }
  return found satisfies Partial<Record<string, Code>>;
}

const windowOf = (slots: Slot[], id: string) => {
  const slot = slots.find((candidate) => candidate.id === id);
  return slot ? { start_at: slot.startUtc, end_at: slot.endUtc } : null;
};

/** The body of the PATCH without its total: only what differs from the order. Null while the form has a problem. `{}` is nothing to change. */
export function editBody(
  form: EditForm,
  order: OrderDetail,
  locale: Locale,
  slots: Slot[],
): EditBody | null {
  if (Object.keys(editProblems(form, { order, locale, slots })).length > 0) return null;
  const initial = initialForm(order);
  const sender: NonNullable<EditBody["sender"]> = {};
  const recipient: NonNullable<EditBody["recipient"]> = {};
  const parcel: NonNullable<EditBody["parcel"]> = {};
  const service: NonNullable<EditBody["service"]> = {};

  if (form.sender.name.trim() !== initial.sender.name.trim()) sender.name = form.sender.name.trim();
  if (addressSent(form.sender, initial.sender.address, initial.sender.zoneId))
    sender.address = {
      text: form.sender.address.trim(),
      landmark: form.sender.landmark.trim(),
      zone_id: form.sender.zoneId,
    };
  if (form.sender.slotId !== "") {
    const slot = windowOf(slots, form.sender.slotId);
    if (slot) sender.slot = slot;
  }

  if (form.recipient.name.trim() !== initial.recipient.name.trim())
    recipient.name = form.recipient.name.trim();
  const phone = normalizePhone(form.recipient.phone);
  if (phone !== null && phone !== normalizePhone(initial.recipient.phone))
    recipient.phone = phone as NonNullable<EditBody["recipient"]>["phone"];
  if (addressSent(form.recipient, initial.recipient.address, initial.recipient.zoneId))
    recipient.address = {
      text: form.recipient.address.trim(),
      landmark: form.recipient.landmark.trim(),
      zone_id: form.recipient.zoneId,
    };
  if (form.recipient.instructions.trim() !== "")
    recipient.instructions = form.recipient.instructions.trim();
  if (form.recipient.smsLocale !== "") recipient.sms_locale = form.recipient.smsLocale;

  if (form.parcelType !== initial.parcelType) parcel.type = form.parcelType;
  const stored = sortedParcels(order);
  if (form.weights.some((text, i) => weightOf(text, i, order) !== stored[i]?.weight_declared_g))
    parcel.parcels = form.weights.map((text, i) => ({ weight_g: weightOf(text, i, order)! }));
  if (form.content.trim() !== "") parcel.content = form.content.trim();
  const declared = parseMillimes(form.declaredValue, locale);
  if (declared.ok && declared.millimes !== null) parcel.declared_value_millimes = declared.millimes;
  if (form.fragile !== initial.fragile) parcel.fragile = form.fragile;
  if (form.packaging !== "") parcel.packaging = form.packaging === "yes";

  if (form.service !== order.service) service.code = form.service;
  if (form.service === "scheduled") {
    const slot = windowOf(slots, form.deliverySlotId);
    if (slot) service.slot = slot;
  } else if (order.service === "scheduled") service.slot = null;

  const body: EditBody = {};
  if (Object.keys(sender).length > 0) body.sender = sender;
  if (Object.keys(recipient).length > 0) body.recipient = recipient;
  if (Object.keys(parcel).length > 0) body.parcel = parcel;
  if (Object.keys(service).length > 0) body.service = service;
  return body;
}

export const isEmptyEdit = (body: EditBody): boolean => Object.keys(body).length === 0;

/** Where a refusal of the server is shown: a field of the form, the total (`quote`), the order's state (`status`) or the page (`form`). */
export type EditRefusal =
  | "notEditable"
  | "missionOpen"
  | "quoteChanged"
  | "codAboveCeiling"
  | "contractRequired"
  | "invoiceOverdue"
  | "creditLimitExceeded"
  | "outOfZone"
  | "addressUnconfirmed"
  | "slotPast"
  | "parcelCountChanged"
  | "tooHeavy"
  | "invalid";
/** What the server may refuse about the new total itself (the cash ceiling; R104, R211 for an order on account). */
export const TOTAL_REFUSALS = [
  "codAboveCeiling",
  "contractRequired",
  "invoiceOverdue",
  "creditLimitExceeded",
] as const;
export type TotalRefusal = (typeof TOTAL_REFUSALS)[number];
/** Keys: `status`, `quote`, `senderAddress`, `recipientAddress`, `senderSlot`, `deliverySlot`, `parcels`, `weight:<i>`, `form`. */
export type EditRefusals = Record<string, EditRefusal>;

export type EditAnswer =
  | { status: "ok"; result: OrderEditResult }
  | { status: "refused"; problems: EditRefusals }
  | { status: "notFound" | "rejected" | "unauthorized" | "forbidden" | "unavailable" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fieldsOf = (error: unknown): { name: string; reason: string }[] => {
  const fields = (error as { error?: { fields?: unknown } } | undefined)?.error?.fields;
  return Array.isArray(fields) ? (fields as { name: string; reason: string }[]) : [];
};

const REASONS = new Set<string>([
  "notEditable",
  "missionOpen",
  "quoteChanged",
  "codAboveCeiling",
  "contractRequired",
  "invoiceOverdue",
  "creditLimitExceeded",
  "outOfZone",
  "addressUnconfirmed",
  "parcelCountChanged",
  "tooHeavy",
]);

const refusalOf = (name: string, reason: string): [string, EditRefusal] => {
  const known = REASONS.has(reason) ? (reason as EditRefusal) : null;
  if (name === "status") return ["status", known ?? "notEditable"];
  if (name === "accepted_total_millimes") return ["quote", known ?? "invalid"];
  if (name === "sender.address") return ["senderAddress", known ?? "invalid"];
  if (name === "recipient.address") return ["recipientAddress", known ?? "invalid"];
  if (name === "sender.slot")
    return ["senderSlot", reason === "slotInvalid" ? "slotPast" : "invalid"];
  if (name === "service.slot")
    return ["deliverySlot", reason === "slotInvalid" ? "slotPast" : "invalid"];
  if (name === "parcel.parcels") return ["parcels", known ?? "invalid"];
  const weight = /^parcel\.parcels\.(\d+)\.weight_g$/.exec(name);
  if (weight) return [`weight:${weight[1]}`, known ?? "invalid"];
  return ["form", "invalid"];
};

/**
 * PATCH /v1/orders/{id} with `total` null (the price only) or the total of that answer (writes). x-replay is `state`: no Idempotency-Key,
 * and the same body goes again after a cut. 409 is the order's state (`status`), or a busy database (a retry like a 5xx); 422 a rule with
 * its field; 400 a body the server refused (sending it again changes nothing).
 */
export async function editOrder(
  client: ApiClient,
  id: string,
  body: EditBody,
  total: number | null,
): Promise<EditAnswer> {
  if (!UUID.test(id)) return { status: "notFound" };
  try {
    const { data, error, response } = await client.PATCH("/v1/orders/{id}", {
      params: { path: { id } },
      body: { ...body, accepted_total_millimes: total },
    });
    if (response.ok && data) return { status: "ok", result: data };
    const fields = fieldsOf(error);
    if (response.status === 409) {
      if (fields.some((f) => f.name === "request" && f.reason === "busy"))
        return { status: "unavailable" };
      const state = fields.find((f) => f.name === "status");
      return {
        status: "refused",
        problems: { status: state?.reason === "missionOpen" ? "missionOpen" : "notEditable" },
      };
    }
    if (response.status === 422) {
      const problems: EditRefusals = {};
      for (const { name, reason } of fields) {
        const [field, refusal] = refusalOf(name, reason);
        problems[field] = refusal;
      }
      return {
        status: "refused",
        problems: Object.keys(problems).length > 0 ? problems : { form: "invalid" },
      };
    }
    if (response.status === 400) return { status: "rejected" };
    if (response.status === 401) return { status: "unauthorized" };
    if (response.status === 403) return { status: "forbidden" };
    if (response.status === 404) return { status: "notFound" };
    return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}
