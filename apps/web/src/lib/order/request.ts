import type { Locale } from "@fastgo/i18n";
import {
  type ServiceCode,
  type ParcelTypeCode,
  type ZoneResult,
  normalizePhone,
  type PaymentCode,
  type Slot,
} from "@fastgo/domain";
import type { DraftQuote, OrderDraft } from "./draft";
import { pinToCheck } from "./funnel";
import { parcelWeightsG } from "./schemas";
import { declaredValueValid } from "./steps";

/** What "Valider la commande" sends (mock of POST /v1/orders). Built from the draft only. */
export type OrderRequest = {
  sender: {
    address: string;
    landmark: string;
    pin: { x: number; y: number } | null;
    zone: ZoneResult;
    /** The picked délégation (api). */
    zoneId?: string;
    name: string;
    phone: string;
    slot: Slot;
  };
  recipient: {
    address: string;
    landmark: string;
    pin: { x: number; y: number } | null;
    zone: ZoneResult;
    zoneId?: string;
    name: string;
    phone: string;
    instructions: string;
    smsLanguage: Locale;
    /** "Enregistrer ce destinataire": kept in the address book once the order is created (CMD-02). */
    save: boolean;
    /** With `save`: false when the text changed after the pin, the saved copy then has none (R209). */
    savePin?: boolean;
  };
  parcel: {
    type: ParcelTypeCode;
    count: number;
    /** One weight per parcel, in whole grams (the length is the count). */
    weightsG: number[];
    content: string;
    declaredValueMillimes: number | null;
    fragile: boolean;
    packaging: boolean;
  };
  service: { code: ServiceCode; slot: Slot | null };
  quote: DraftQuote;
  acceptedQuoteId: string | null;
  payment: PaymentCode;
  termsAccepted: boolean;
  /** R607: true only when the sender accepted the port dû terms (payment "cashDelivery"). */
  freightPayerAccepted: boolean;
};

/** Builds the request, or null when a field the server needs is missing. */
export function buildOrderRequest(draft: OrderDraft, termsAccepted: boolean): OrderRequest | null {
  const { sender, recipient, parcel, service } = draft;
  const senderPhone = normalizePhone(sender.phone);
  const recipientPhone = normalizePhone(recipient.phone);
  const weightsG = parcelWeightsG(parcel.count, parcel.weights);
  if (
    !senderPhone ||
    !recipientPhone ||
    !sender.address.zone ||
    !recipient.address.zone ||
    !sender.slot ||
    !parcel.type ||
    weightsG == null ||
    !declaredValueValid(parcel.declaredValueMillimes) ||
    parcel.declaredValueInvalid === true ||
    !service.code ||
    !draft.quote ||
    !draft.payment
  ) {
    return null;
  }
  return {
    sender: {
      address: sender.address.text,
      landmark: sender.address.landmark,
      pin: sender.address.pin,
      zone: sender.address.zone,
      ...(sender.address.zoneId ? { zoneId: sender.address.zoneId } : {}),
      name: sender.name.trim(),
      phone: senderPhone,
      slot: sender.slot,
    },
    recipient: {
      address: recipient.address.text,
      landmark: recipient.address.landmark,
      pin: recipient.address.pin,
      zone: recipient.address.zone,
      ...(recipient.address.zoneId ? { zoneId: recipient.address.zoneId } : {}),
      name: recipient.name.trim(),
      phone: recipientPhone,
      instructions: recipient.instructions.trim(),
      smsLanguage: recipient.smsLanguage,
      save: recipient.save,
      ...(recipient.save && pinToCheck(recipient.address) ? { savePin: false } : {}),
    },
    parcel: {
      type: parcel.type,
      count: weightsG.length,
      weightsG,
      content: parcel.content.trim(),
      declaredValueMillimes: parcel.declaredValueMillimes,
      fragile: parcel.fragile,
      packaging: parcel.packaging,
    },
    service: { code: service.code, slot: service.code === "scheduled" ? service.slot : null },
    quote: draft.quote,
    acceptedQuoteId: draft.acceptedQuoteId,
    payment: draft.payment,
    termsAccepted,
    freightPayerAccepted: draft.payment === "cashDelivery" && draft.freightPayerAccepted === true,
  };
}

/** Stable text of a value (object keys sorted), used as the request fingerprint. */
export function fingerprint(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : 1,
    );
    return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${fingerprint(inner)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
