import type { components } from "@fastgo/contract";
import type { Actor } from "../http/session.ts";
import type { Pin } from "../me/me.repo.ts";
import type { OrderCreate } from "../orders/orders.service.ts";
import {
  type AnnouncedFees,
  type AppliedSurchargeOut,
  buyerOf,
  type PricingService,
} from "../pricing/pricing.service.ts";

/** One order a company sends without a screen: a line of an import (MER5) or a call of its own software (PRO-07). */
export type CompanyOrder = {
  service: components["schemas"]["OrderImportInput"]["service"];
  parcelType: OrderCreate["parcel"]["type"];
  paymentMode: OrderCreate["payment_mode"];
  fragile: boolean;
  pickup: {
    text: string;
    landmark: string;
    zoneId: string;
    slot: { start_at: string; end_at: string };
    /** CMD-02: of the company's pickup point at this address (`pickupPin`). */
    pin: Pin | null;
  };
  recipient: {
    name: string;
    phone: string;
    text: string;
    landmark: string;
    zoneId: string;
    instructions: string;
  };
  parcels: { weightG: number; codMillimes: number }[];
  content: string;
};

/**
 * The quote of such an order: the body `createOrder` would get for it, and the later fees and surcharges the quote carries. THE one place: every check and
 * price after it is `OrdersService`'s, so the import and the partner route cannot drift apart.
 */
export async function priceCompanyOrder(
  pricing: Pick<PricingService, "quote">,
  actor: Actor,
  sender: { companyName: string; phone: string },
  o: CompanyOrder,
  /** R205, R207: the surcharges an import holds for its whole run; left out: those in force. */
  surcharges?: AppliedSurchargeOut[],
): Promise<{ body: OrderCreate; fees: AnnouncedFees; surcharges: AppliedSurchargeOut[] }> {
  const parcels = o.parcels.map((p) => ({ weight_g: p.weightG }));
  // The quote is bound to the text and the pin of each address: the same on the quote and on the order.
  const pin = o.pickup.pin ? { pin: o.pickup.pin } : {};
  const quote = await pricing.quote(
    {
      service: o.service,
      parcel_type: o.parcelType,
      parcels,
      ...(o.fragile ? { fragile: true } : {}),
      departure: { text: o.pickup.text, zone_id: o.pickup.zoneId, ...pin },
      arrival: { text: o.recipient.text, zone_id: o.recipient.zoneId },
      pickup_start_at: o.pickup.slot.start_at,
    },
    buyerOf(actor),
    surcharges,
  );
  const cod = o.parcels.map((p) => p.codMillimes);
  const body: OrderCreate = {
    quote_id: quote.id,
    accepted_total_millimes: quote.total_millimes,
    sender: {
      name: sender.companyName,
      phone: sender.phone,
      address: { text: o.pickup.text, landmark: o.pickup.landmark, ...pin },
      slot: o.pickup.slot,
    },
    recipient: {
      name: o.recipient.name,
      phone: o.recipient.phone,
      address: { text: o.recipient.text, landmark: o.recipient.landmark },
      instructions: o.recipient.instructions,
      save: false,
    },
    parcel: {
      type: o.parcelType,
      parcels,
      content: o.content,
      fragile: o.fragile,
      packaging: false,
      ...(cod.some((c) => c > 0) ? { cod_millimes: cod } : {}),
    },
    service: { code: o.service },
    payment_mode: o.paymentMode,
    freight_payer_accepted: false,
    terms_accepted: true,
  };
  return { body, fees: quote.announced_fees, surcharges: quote.surcharges ?? [] };
}
