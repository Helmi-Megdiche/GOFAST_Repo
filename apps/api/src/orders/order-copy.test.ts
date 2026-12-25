import { describe, expect, it } from "vitest";
import { type CopySource, orderCopyOf } from "./order-copy.ts";

// CMD-11: what a stored order gives to a new one. All data is fake.
const stored: CopySource = {
  senderName: "Expediteur Test",
  senderPhone: "+21620000001",
  landmarkByRecipient: false,
  pickup: {
    text: "12 Rue Test",
    landmark: "Porte bleue",
    pin: { x: 10.05, y: 36.05 },
    zoneId: "a",
  },
  recipient: {
    name: "Destinataire Test",
    phone: "+21620000002",
    locale: "ar",
    instructions: "Sonner",
    address: { text: "34 Avenue Test", landmark: "", pin: null, zoneId: "b" },
  },
  parcelType: "small",
  parcels: [
    { weight_g: 2500, codMillimes: 40000 },
    { weight_g: 1000, codMillimes: 0 },
  ],
  content: "Documents",
  declaredValueMillimes: 120000,
  fragile: true,
  packaging: false,
  service: "standard",
};

describe("CMD-11: orderCopyOf", () => {
  it("CMD-11: keeps what was typed, parcel by parcel", () => {
    expect(orderCopyOf(stored)).toEqual({
      sender: {
        name: "Expediteur Test",
        phone: "+21620000001",
        address: {
          text: "12 Rue Test",
          landmark: "Porte bleue",
          pin: { x: 10.05, y: 36.05 },
          zone_id: "a",
        },
      },
      recipient: {
        name: "Destinataire Test",
        phone: "+21620000002",
        address: { text: "34 Avenue Test", landmark: "", pin: null, zone_id: "b" },
        instructions: "Sonner",
        sms_locale: "ar",
      },
      parcel: {
        type: "small",
        parcels: [{ weight_g: 2500 }, { weight_g: 1000 }],
        content: "Documents",
        declared_value_millimes: 120000,
        fragile: true,
        packaging: false,
        cod_millimes: [40000, 0],
      },
      service: "standard",
    });
  });

  it("CMD-11: gives empty texts and a null zone for what the order no longer has", () => {
    const gone = { text: null, landmark: "", pin: null, zoneId: null } as unknown;
    const copy = orderCopyOf({
      ...stored,
      pickup: gone as CopySource["pickup"],
      declaredValueMillimes: null,
    });
    expect(copy.sender.address).toEqual({ text: "", landmark: "", pin: null, zone_id: null });
    expect(copy.parcel.declared_value_millimes).toBeNull();
  });

  it("CMD-11 SUI-03: leaves out a landmark the recipient wrote, and keeps the sender's", () => {
    const recipient = {
      ...stored.recipient,
      address: { ...stored.recipient.address, landmark: "Code de porte 1234" },
    };
    const landmark = (landmarkByRecipient: boolean) =>
      orderCopyOf({ ...stored, recipient, landmarkByRecipient }).recipient.address.landmark;
    expect(landmark(true)).toBe("");
    expect(landmark(false)).toBe("Code de porte 1234");
  });
});
