import { usesApi } from "../api/domains";
import { MOCK_CODE_VALUE_THRESHOLD_MILLIMES } from "../data/mock-rules";
import { isTargetVerified } from "../data/otp";
import {
  isSlotInFuture,
  addressPriceKey,
  isQuoteValid,
  priceKey,
  type PriceInput,
  normalizePhone,
  proofFor,
  type ServiceCode,
  type ZoneResult,
} from "@fastgo/domain";
import type { QuoteAsk } from "../data/ports";
import type { AddressDraft, DraftQuote, OrderDraft } from "./draft";
import { samePin } from "./map-pin";
import { phoneProofFor } from "./phone-proof";
import { pricingPort } from "../data";
import { parcelWeightsG, personSchema, requiredText } from "./schemas";

/** The five steps, in order, with their path under /commander. */
export const STEPS = ["sender", "recipient", "parcel", "service", "review"] as const;
export type StepId = (typeof STEPS)[number];

export const STEP_PATHS: Record<StepId | "outOfZone" | "code", string> = {
  sender: "/commander/expediteur",
  recipient: "/commander/destinataire",
  parcel: "/commander/colis",
  service: "/commander/service",
  review: "/commander/verification",
  code: "/commander/code",
  outOfZone: "/commander/hors-zone",
};

/** In zone only once confirmed (suggestion or pin) and checked: "unknown" never reaches a price. */
export function addressInZone(address: AddressDraft): boolean {
  return address.confirmed && address.zone?.status === "in-zone";
}

export function addressOutOfZone(address: AddressDraft): boolean {
  return address.confirmed && address.zone?.status === "out-of-zone";
}

function senderDone(draft: OrderDraft, at: number): boolean {
  return (
    addressInZone(draft.sender.address) &&
    personSchema.safeParse(draft.sender).success &&
    isSlotInFuture(draft.sender.slot, at)
  );
}

function recipientDone(draft: OrderDraft): boolean {
  return addressInZone(draft.recipient.address) && personSchema.safeParse(draft.recipient).success;
}

/** No declared value, or a stored integer number of millimes (parsed once, on W13). */
export function declaredValueValid(millimes: number | null | undefined): boolean {
  return (
    millimes === null ||
    (typeof millimes === "number" && Number.isSafeInteger(millimes) && millimes >= 0)
  );
}

function parcelDone(draft: OrderDraft): boolean {
  const { parcel } = draft;
  return (
    parcel.type != null &&
    parcelWeightsG(parcel.count, parcel.weights) != null &&
    requiredText.safeParse(parcel.content).success &&
    declaredValueValid(parcel.declaredValueMillimes) &&
    parcel.declaredValueInvalid !== true
  );
}

/** The services both the departure and the arrival zones offer (W14, the guard and createOrder). */
export function servicesOffered(
  departure: ZoneResult | null | undefined,
  arrival: ZoneResult | null | undefined,
): ServiceCode[] {
  if (departure?.status !== "in-zone" || arrival?.status !== "in-zone") return [];
  return arrival.services.filter((code) => departure.services.includes(code));
}

export function offeredServices(draft: OrderDraft): ServiceCode[] {
  return servicesOffered(draft.sender.address.zone, draft.recipient.address.zone).filter(
    (code) => !lacksPackagingPrice(draft, code),
  );
}

/** GOFAST packaging chosen on a service that has no packaging price yet ([PRIX]): never priced. */
export function lacksPackagingPrice(draft: OrderDraft, service: ServiceCode): boolean {
  return (
    draft.parcel.packaging &&
    draft.parcel.type != null &&
    !pricingPort().packagingPriced(service, draft.parcel.type)
  );
}

function serviceDone(draft: OrderDraft, at: number): boolean {
  // A priced field changed since the quote (e.g. the weight on W13): W14 prices it again (R205).
  if (draft.service.code == null || !quoteMatches(draft)) return false;
  // An address changed since W14 to a zone without this service (e.g. Programmée). An API quote
  // already proves its packaging price, also before the catalog is read again (GH-158).
  const offered = draft.quote?.api
    ? servicesOffered(draft.sender.address.zone, draft.recipient.address.zone)
    : offeredServices(draft);
  if (!offered.includes(draft.service.code)) return false;
  if (draft.service.code === "scheduled" && !isSlotInFuture(draft.service.slot, at)) return false;
  return true;
}

/** What the visitor sees if the quote no longer matches what they ordered. */
export function priceInputOf(draft: OrderDraft): PriceInput | null {
  const weights = parcelWeightsG(draft.parcel.count, draft.parcel.weights);
  const zone = draft.recipient.address.zone;
  // Distance is priced: both addresses are part of the input.
  if (!draft.service.code || !draft.parcel.type || weights == null || zone?.status !== "in-zone")
    return null;
  return {
    service: draft.service.code,
    parcelType: draft.parcel.type,
    parcels: weights.map((weightG) => ({ weightG })),
    fragile: draft.parcel.fragile,
    packaging: draft.parcel.packaging,
    zone: zone.zone,
    from: addressPriceKey(draft.sender.address),
    to: addressPriceKey(draft.recipient.address),
  };
}

/**
 * A recalculated quote (R205), waiting for the customer to accept it. The total of the accepted
 * quote it replaces is kept in the draft, so "Avant : …" survives a reload.
 */
export function withNewQuote(draft: OrderDraft, quote: DraftQuote): OrderDraft {
  const replacedAccepted = draft.quote != null && draft.acceptedQuoteId === draft.quote.id;
  return newAttempt({
    ...draft,
    quote,
    // R607: the box names the freight amount, which is the old quote's: it has to be ticked again.
    freightPayerAccepted: false,
    previousTotalMillimes: replacedAccepted
      ? (draft.quote?.totalMillimes ?? null)
      : draft.previousTotalMillimes,
  });
}

/**
 * GH-158: an order was sent with this key and refused, so a new price is a new attempt with a new
 * key. Never while an answer is awaited (R202). The mock keeps one key per draft, as before.
 */
function newAttempt(draft: OrderDraft): OrderDraft {
  if (draft.submitAttemptedAt == null || draft.pendingSubmit || !usesApi("pricing")) return draft;
  return { ...draft, idempotencyKey: crypto.randomUUID(), submitAttemptedAt: null };
}

/** The quote request of the draft, for its service or for the one given (the W14 cards). */
export function quoteAskOf(draft: OrderDraft, service = draft.service.code): QuoteAsk | null {
  const input = priceInputOf({ ...draft, service: { ...draft.service, code: service } });
  if (!input) return null;
  return {
    input,
    departure: draft.sender.address,
    arrival: draft.recipient.address,
    declaredValueMillimes: draft.parcel.declaredValueMillimes ?? null,
    pickupStartAt: draft.sender.slot?.startUtc ?? null,
    promoCode: draft.promoCode ?? null,
  };
}

/** D8, R401: the proof the review step announces, with the threshold of the quote (ZA3). */
export function draftProof(draft: OrderDraft) {
  const api = draft.quote?.api;
  return proofFor(
    {
      fragile: draft.parcel.fragile,
      // The order form has no COD amount yet: no parcel is treated as COD (answer to question 2).
      cod: false,
      declaredValueMillimes: draft.parcel.declaredValueMillimes ?? null,
    },
    api ? (api.codeValueThresholdMillimes ?? null) : MOCK_CODE_VALUE_THRESHOLD_MILLIMES,
  );
}

export function quoteMatches(draft: OrderDraft): boolean {
  const input = priceInputOf(draft);
  if (!input || !draft.quote || priceKey(input) !== priceKey(draft.quote.input)) return false;
  const api = draft.quote.api;
  if (!api && usesApi("pricing")) return false;
  // The domain key has none of these, and the server takes them from the quote, not from the order
  // body (RV-05, RV-38): a moved delivery délégation would be delivered to the old one.
  // CMD-02: a pinned side is the pin, which the server takes the zone from; an unpinned one is the
  // délégation, and its quote must not have been asked with a pin.
  const side = (address: AddressDraft, zoneId: string, pin: AddressDraft["pin"] | undefined) =>
    address.pin ? samePin(pin, address.pin) : !pin && zoneId === address.zoneId;
  return (
    !api ||
    (side(draft.sender.address, api.departureZoneId, api.departurePin) &&
      side(draft.recipient.address, api.arrivalZoneId, api.arrivalPin) &&
      api.declaredValueMillimes === (draft.parcel.declaredValueMillimes ?? null) &&
      // CMD-10: the discount is of the code the quote was asked with.
      (api.promoCode ?? null) === (draft.promoCode ?? null) &&
      // R207: the night was decided for this pickup slot.
      (api.pickupStartAt ?? null) === (draft.sender.slot?.startUtc ?? null))
  );
}

/**
 * The step guard (plan section 2): where someone who opens `wanted` directly must go instead.
 * Out of zone goes to W17 before any price (R201). Returns null when `wanted` is reachable.
 */
export function redirectFor(
  draft: OrderDraft | null,
  wanted: StepId,
  at: number,
): keyof typeof STEP_PATHS | null {
  if (!draft) return wanted === "sender" ? null : "sender";
  // R202: an order whose answer never came back only offers "Réessayer" on W15, before any other
  // check (a pickup slot that started since must not hide it).
  if (draft.pendingSubmit) return wanted === "review" ? null : "review";
  if (addressOutOfZone(draft.sender.address) || addressOutOfZone(draft.recipient.address)) {
    return wanted === "sender" || wanted === "recipient" ? null : "outOfZone";
  }
  const done: Record<StepId, boolean> = {
    sender: senderDone(draft, at),
    recipient: recipientDone(draft),
    parcel: parcelDone(draft),
    service: serviceDone(draft, at),
    review: false,
  };
  for (const step of STEPS) {
    if (step === wanted) return null;
    if (!done[step]) return step;
  }
  return null;
}

/** Same full phone as the one verified for this draft. */
export function draftPhoneVerified(draft: OrderDraft): boolean {
  const phone = normalizePhone(draft.sender.phone);
  return phone != null && draft.verifiedPhone === phone;
}

/**
 * The draft's verified phone is still accepted by the server: same phone, and its order code was
 * verified less than CODE_VERIFIED_WINDOW_MS ago and not used yet (final review I1). The draft flag
 * alone is not proof: past the window the code step must be offered again.
 * On the api the proof is the phone_check_id held in memory: a reload before sending asks a new code.
 */
export function draftPhoneProven(draft: OrderDraft): boolean {
  if (!draftPhoneVerified(draft)) return false;
  return usesApi("auth")
    ? phoneProofFor(draft.sender.phone) !== null
    : isTargetVerified({ channel: "sms", value: draft.sender.phone }, "order");
}

/**
 * CMD-10: a re-quote with the code was refused. The code comes off, the customer is told, and the
 * price asked next is not accepted until they say so (R205).
 */
export function withoutRefusedPromo(
  draft: OrderDraft,
  status: "promoRefused" | "promoLimited",
): OrderDraft {
  if (!draft.promoCode) return draft;
  return {
    ...draft,
    promoCode: null,
    promoNotice: status === "promoLimited" ? "limited" : "invalid",
  };
}

export { isQuoteValid };
