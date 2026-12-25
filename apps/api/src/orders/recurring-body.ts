import type { components } from "@fastgo/contract";
import type { RecurringDay } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { QuoteRequest } from "../pricing/pricing.service.ts";
import { orderCopyOf, type CopySource } from "./order-copy.ts";
import type { AccountRow, OrderCreate } from "./orders.service.ts";
import type { PaymentMode } from "./recurring.repo.ts";

type Copy = components["schemas"]["OrderCopy"];

/** The source order as a new one starts from it. An erased name, phone or address (R105) is never put in a new order. */
export function usableCopy(source: CopySource): Copy {
  const copy = orderCopyOf(source);
  const { sender, recipient } = copy;
  if (
    [sender.name, sender.address.text, recipient.name, recipient.phone].some(
      (v) => !v,
    ) ||
    !recipient.address.text
  )
    throw new ApiError("RULE_REFUSED", [{ name: "source_order_id", reason: "unavailable" }]);
  return copy;
}

/**
 * R102: the sender phone of each order of a recurring one is the verified phone of the person who agreed, read when the order is made,
 * never the source's: that phone was proved by SMS, so no new code is asked. The sender's name and address stay the source's.
 */
export function verifiedPhone(account: AccountRow | null): string {
  if (!account?.phoneVerified || !account.phone)
    throw new ApiError("RULE_REFUSED", [{ name: "sender.phone", reason: "phoneRequired" }]);
  return account.phone;
}

const address = ({ pin, zone_id, ...a }: Copy["sender"]["address"]) => ({
  ...a,
  ...(pin ? { pin } : {}),
  ...(zone_id ? { zone_id } : {}),
});

/** The quote of one day: the source's parcels and addresses, today's grid, that slot's night surcharge. */
export const quoteRequestOf = (c: Copy, startAt: string): QuoteRequest => ({
  service: c.service,
  parcel_type: c.parcel.type,
  parcels: c.parcel.parcels,
  fragile: c.parcel.fragile,
  packaging: c.parcel.packaging,
  declared_value_millimes: c.parcel.declared_value_millimes,
  departure: address(c.sender.address),
  arrival: address(c.recipient.address),
  pickup_start_at: startAt,
});

/** The body of `createOrder` for one day. */
export function orderBodyOf(
  c: Copy,
  terms: { paymentMode: PaymentMode; freightPayerAccepted: boolean },
  day: RecurringDay,
  quote: { id: string; totalMillimes: number },
  senderPhone: string,
): OrderCreate {
  return {
    quote_id: quote.id,
    accepted_total_millimes: quote.totalMillimes,
    sender: {
      name: c.sender.name,
      phone: senderPhone,
      address: address(c.sender.address),
      slot: { start_at: day.startAt, end_at: day.endAt },
    },
    recipient: { ...c.recipient, address: address(c.recipient.address), save: false },
    parcel: {
      type: c.parcel.type,
      parcels: c.parcel.parcels,
      content: c.parcel.content,
      declared_value_millimes: c.parcel.declared_value_millimes,
      fragile: c.parcel.fragile,
      packaging: c.parcel.packaging,
      // PRO-04: the COD of each parcel is repeated
      ...(c.parcel.cod_millimes.some((m) => m > 0) ? { cod_millimes: c.parcel.cod_millimes } : {}),
    },
    service: { code: c.service },
    payment_mode: terms.paymentMode,
    freight_payer_accepted: terms.freightPayerAccepted,
    terms_accepted: true,
  };
}
