/**
 * Test helper (unit tests only): a draft that is complete up to W15, priced at T0, with fake data.
 * Not used by the app.
 */
import { type ZoneResult } from "@fastgo/domain";
import { exampleMakeQuote, exampleAvailableSlots } from "@/lib/order/example-data";
import { emptyDraft, type DraftQuote, type OrderDraft } from "./draft";
import { priceInputOf } from "./steps";

export const TEST_PHONE = "+216 20 000 000";
export const IN_ZONE: ZoneResult = {
  status: "in-zone",
  services: ["express", "standard", "scheduled"],
  zone: "A",
};

export function readyDraft(at: number): OrderDraft {
  const draft = emptyDraft(at);
  const ready: OrderDraft = {
    ...draft,
    sender: {
      address: {
        text: "Avenue Habib Bourguiba",
        confirmed: true,
        pin: null,
        zone: IN_ZONE,
        landmark: "",
      },
      name: "Yasmine K.",
      phone: TEST_PHONE,
      slot: exampleAvailableSlots(at)[0]!,
    },
    recipient: {
      ...draft.recipient,
      address: {
        text: "Rue Ibn Khaldoun",
        confirmed: true,
        pin: null,
        zone: IN_ZONE,
        landmark: "",
      },
      name: "Amel B.",
      phone: "+216 50 000 000",
    },
    parcel: {
      type: "small",
      count: "1",
      weights: ["2"],
      packaging: false,
      content: "Vêtements",
      declaredValueMillimes: 48_500,
      fragile: true,
    },
    service: { code: "standard", slot: null },
    payment: "cashPickup",
    termsAccepted: true,
  };
  const quote = exampleMakeQuote(priceInputOf(ready)!, at);
  return { ...ready, quote, acceptedQuoteId: quote.id };
}

export const DEPARTURE_ID = "11111111-1111-4111-8111-111111111111";
export const ARRIVAL_ID = "22222222-2222-4222-8222-222222222222";

/** The same draft as the API leaves it: picked délégations and an API quote (vat, stamp unpriced). */
export function apiReadyDraft(at: number): OrderDraft {
  const base = readyDraft(at);
  const zoned = (address: OrderDraft["sender"]["address"], id: string) => ({
    ...address,
    zoneId: id,
    zone: { status: "in-zone" as const, services: ["standard" as const], zone: id },
  });
  const draft: OrderDraft = {
    ...base,
    sender: { ...base.sender, address: zoned(base.sender.address, DEPARTURE_ID) },
    recipient: { ...base.recipient, address: zoned(base.recipient.address, ARRIVAL_ID) },
    parcel: { ...base.parcel, fragile: false },
  };
  const lines: DraftQuote["lines"] = { ...base.quote!.lines };
  delete lines.vat;
  delete lines.stamp;
  const quote: DraftQuote = {
    ...base.quote!,
    input: priceInputOf(draft)!,
    lines,
    api: {
      departureZoneId: DEPARTURE_ID,
      departureZoneName: "Ariana Ville",
      arrivalZoneId: ARRIVAL_ID,
      arrivalZoneName: "La Marsa",
      declaredValueMillimes: draft.parcel.declaredValueMillimes,
      pickupStartAt: draft.sender.slot!.startUtc,
      unpricedLines: ["vat", "stamp"],
      taxBasis: null,
      announcedFees: {
        retryFeeMillimes: 0,
        returnFeeMillimes: 5_300,
        travelFeeMillimes: 5_200,
      },
    },
  };
  return { ...draft, quote, acceptedQuoteId: quote.id };
}
