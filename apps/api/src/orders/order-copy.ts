import type { components } from "@fastgo/contract";
import type { EditStored } from "./orders.service.ts";

type Copy = components["schemas"]["OrderCopy"];
type Address = components["schemas"]["OrderCopyAddress"];

/** CMD-11: the parts of a stored order that a new one can start from (`OrdersRepo.readEditable` gives them). */
export type CopySource = Pick<
  EditStored,
  | "service"
  | "senderName"
  | "pickup"
  | "recipient"
  | "parcelType"
  | "parcels"
  | "content"
  | "declaredValueMillimes"
  | "fragile"
  | "packaging"
> & {
  senderPhone: string;
  /** SUI-03: the recipient wrote the delivery landmark, for the driver. */ landmarkByRecipient: boolean;
};

const address = (a: CopySource["pickup"]): Address => ({
  text: a.text ?? "",
  landmark: a.landmark,
  pin: a.pin,
  zone_id: a.zoneId ?? null,
});

/** The stored order as `OrderCopy`, staff corrections included. No price, slot, promo code, payment or measured weight. */
export function orderCopyOf(s: CopySource): Copy {
  return {
    sender: { name: s.senderName, phone: s.senderPhone, address: address(s.pickup) },
    recipient: {
      name: s.recipient.name,
      phone: s.recipient.phone,
      // Theirs, never shown to the sender: it may hold a door code.
      address: address(
        s.landmarkByRecipient ? { ...s.recipient.address, landmark: "" } : s.recipient.address,
      ),
      instructions: s.recipient.instructions,
      sms_locale: s.recipient.locale as Copy["recipient"]["sms_locale"],
    },
    parcel: {
      type: s.parcelType,
      parcels: s.parcels.map((p) => ({ weight_g: p.weight_g })) as Copy["parcel"]["parcels"],
      content: s.content,
      declared_value_millimes: s.declaredValueMillimes,
      fragile: s.fragile,
      packaging: s.packaging,
      cod_millimes: s.parcels.map((p) => p.codMillimes),
    },
    service: s.service,
  };
}
