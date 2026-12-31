import { nextRecurringDay, samePrice, type AgreedPrice, type RecurringDay } from "@fastgo/domain";
import { PICKUP_WINDOWS } from "../data/fixtures/slots";
import type { OrderCopyAddressView, OrderCopyView, PricingPort, QuoteAsk } from "../data/ports";
import type { AddressDraft, DraftQuote } from "./draft";

/** CMD-11: what the recurring order screens work out, without React. */

export type PickupWindow = { start: string; end: string };

/** The distinct pickup windows the order form offers. */
export const pickupWindows = (): PickupWindow[] =>
  PICKUP_WINDOWS.filter((window) => window.dayOffset === 0).map(({ start, end }) => ({
    start,
    end,
  }));

/** The first pickup after `at`; null until a day and a window are chosen. */
export function firstPickup(
  weekdays: readonly number[],
  window: PickupWindow | null,
  at: number,
): RecurringDay | null {
  if (!window || weekdays.length === 0) return null;
  return nextRecurringDay({ weekdays, pickupStart: window.start, pickupEnd: window.end }, at);
}

const addressOf = (from: OrderCopyAddressView): AddressDraft => ({
  text: from.text,
  landmark: from.landmark,
  confirmed: true,
  pin: from.pin,
  zone: null,
  zoneId: from.zoneId ?? undefined,
});

/**
 * R205, R206: the quote of one day, as the worker asks it: the source's parcels and addresses, that
 * pickup start. `mockPricing`: the mock prices by the zone of the address text, so it is checked
 * first; the API takes the délégation or the pin itself (null).
 */
export async function quoteAskOfCopy(
  copy: OrderCopyView,
  startAt: string,
  mockPricing: Pick<PricingPort, "checkZone"> | null,
): Promise<QuoteAsk> {
  const departure = addressOf(copy.sender.address);
  const arrival = addressOf(copy.recipient.address);
  if (mockPricing) {
    for (const address of [departure, arrival]) {
      const zone = await mockPricing.checkZone(address);
      if (zone.status === "in-zone" || zone.status === "out-of-zone") address.zone = zone;
    }
  }
  const { parcel } = copy;
  return {
    input: {
      service: copy.service,
      parcelType: parcel.type,
      parcels: parcel.weightsG.map((weightG) => ({ weightG })),
      fragile: parcel.fragile,
      packaging: parcel.packaging,
      zone: arrival.zone?.status === "in-zone" ? arrival.zone.zone : "",
      from: departure.text,
      to: arrival.text,
    },
    departure,
    arrival,
    declaredValueMillimes: parcel.declaredValueMillimes,
    pickupStartAt: startAt,
    promoCode: null,
  };
}

/** R205: the total and the three announced fees (the mock announces its constants). */
export function agreedPriceOf(
  quote: DraftQuote,
  mockFees: Omit<AgreedPrice, "totalMillimes">,
): AgreedPrice {
  const fees = quote.api?.announcedFees ?? mockFees;
  return { totalMillimes: quote.totalMillimes, ...fees };
}

export const samePriceAs = (before: AgreedPrice, after: AgreedPrice) => samePrice(before, after);

export const RECURRING_REASONS = [
  "priceChanged",
  "accountSuspended",
  "returnFeeDue",
  "invoiceOverdue",
  "creditLimitExceeded",
  "contractRequired",
  "tooManyUnconfirmed",
  "tooManyToRecipient",
  "outOfZone",
  "tooHeavy",
  "priceUnavailable",
  "phoneRequired",
  "holderGone",
  "unavailable",
  "late",
] as const;

export type ReasonKey = (typeof RECURRING_REASONS)[number] | "unknown";

export const reasonKey = (reason: string): ReasonKey =>
  RECURRING_REASONS.find((known) => known === reason) ?? "unknown";

/** False when a yes cannot change anything: the content of the order itself cannot be sent. */
export const answerable = (reason: string): boolean =>
  !["unavailable", "outOfZone", "tooHeavy"].includes(reason);

/** What a send that was refused can be told (the 422 reasons of the recurring order writes). */
export const RECURRING_REFUSALS = [
  "returnFeeDue",
  "accountSuspended",
  "invoiceOverdue",
  "creditLimitExceeded",
  "contractRequired",
  "tooManyUnconfirmed",
  "tooManyToRecipient",
  "freightPayerRequired",
  "outOfZone",
  "tooHeavy",
  "priceUnavailable",
  "phoneRequired",
  "slotInvalid",
  "tooMany",
  "alreadyActive",
  "promoNotRepeatable",
  "notFinished",
  "notRepeatable",
  "unavailable",
  "dailyLimit",
] as const;

export const refusalKey = (reason: string): (typeof RECURRING_REFUSALS)[number] | "unknown" =>
  RECURRING_REFUSALS.find((known) => known === reason) ?? "unknown";
