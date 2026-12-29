import { usesApi } from "../api/domains";
import { pricingPort } from "../data";
import type { OrderCopyAddressView, OrderCopyView } from "../data/ports";
import { sessionOwner, type Session } from "../data/session";
import { checkZone } from "../data/zones";
import type { Slot } from "@fastgo/domain";
import {
  addressMark,
  contactMark,
  emptyDraft,
  isDraftLocked,
  loadDraft,
  saveDraft,
  withSenderPhone,
  type AddressDraft,
  type OrderDraft,
} from "./draft";
import { typedAddress, withPinCheck } from "@fastgo/domain";
import { confirmedText } from "./saved";

/** A draft that waits for an order answer, or for its account, is never touched (R202, GH-143). */
export const draftUntouchable = () => isDraftLocked() || loadDraft()?.pendingSubmit != null;

/**
 * Something the customer would lose. The dates, the key and a pickup slot alone do not count, nor do
 * the name and phone the form filled in from the account and nobody changed (O3).
 * `inApp`: nor does what the Android app fills in from the account (APP-02): the sender's name and phone, and an address left as it was.
 */
export function draftHasInput(draft: OrderDraft | null, inApp = false): boolean {
  if (!draft) return false;
  const { sender, recipient, parcel, service } = draft;
  const located = (address: AddressDraft) =>
    address.text.trim() !== "" ||
    address.landmark !== "" ||
    address.pin != null ||
    Boolean(address.zoneId);
  return (
    (located(sender.address) &&
      !(inApp && sender.address.prefilledMark === addressMark(sender.address))) ||
    (!inApp &&
      (sender.name !== "" || sender.phone !== "") &&
      sender.prefilledContact !== contactMark(sender)) ||
    located(recipient.address) ||
    recipient.name !== "" ||
    recipient.phone !== "" ||
    recipient.instructions !== "" ||
    recipient.smsLanguage !== "fr" ||
    recipient.save ||
    parcel.type != null ||
    parcel.count !== "1" ||
    parcel.weights.some((weight) => weight !== "") ||
    parcel.content !== "" ||
    parcel.declaredValueMillimes != null ||
    parcel.declaredValueInvalid === true ||
    parcel.fragile ||
    parcel.packaging ||
    service.code != null ||
    Boolean(draft.promoCode)
  );
}

/**
 * A copied address. Its zone is checked now, as it may have left the served zone (R201); without an
 * answer it stays unchecked and the step checks it.
 */
async function addressOf(from: OrderCopyAddressView): Promise<AddressDraft> {
  const { text, landmark, pin, zoneId } = from;
  const empty = { text, landmark, confirmed: false, pin: null, zone: null };
  if (!usesApi("pricing")) {
    return text ? { ...empty, ...confirmedText(text, await checkZone(text)) } : empty;
  }
  const located: AddressDraft = pin
    ? { ...empty, pin, pinText: text.trim() || undefined }
    : { ...empty, zoneId: zoneId ?? undefined };
  const address = typedAddress(located, text);
  if (!pin && !zoneId) return address;
  const zone = await pricingPort().checkZone(address);
  if (zone.status !== "in-zone" && zone.status !== "out-of-zone") return address;
  return pin ? withPinCheck(address, zone) : { ...address, zone };
}

/** Grams as the W13 field takes them, in every language: 2500 is "2,5". */
const typedKg = (grams: number) => (grams > 0 ? String(grams / 1000).replace(".", ",") : "");

/**
 * CMD-11: a new order from a past one, priced again by the normal steps (R205, R206). It is a new
 * draft, so a new idempotency key. Never copied: slots, quote, promo code, payment, terms, verified
 * phone. "kept": the draft there is must stay (R202, GH-143). "dropped": this person signed out, or
 * `wanted` says the screen was left: nothing is written.
 */
export async function seedFromOrder(
  copy: OrderCopyView,
  session: Session,
  options: { slot?: Slot | null; wanted?: () => boolean } = {},
): Promise<"seeded" | "kept" | "dropped"> {
  const [from, to] = await Promise.all([
    addressOf(copy.sender.address),
    addressOf(copy.recipient.address),
  ]);
  if (sessionOwner() !== session.userId || options.wanted?.() === false) return "dropped";
  if (draftUntouchable()) return "kept";
  const draft = emptyDraft();
  const { parcel, recipient } = copy;
  saveDraft(
    withSenderPhone(
      {
        ...draft,
        sender: {
          address: from,
          name: copy.sender.name,
          phone: "",
          slot: options.slot ?? null,
        },
        recipient: {
          address: to,
          name: recipient.name,
          phone: recipient.phone,
          instructions: recipient.instructions,
          smsLanguage: recipient.smsLanguage,
          save: false,
        },
        parcel: {
          ...draft.parcel,
          type: parcel.type,
          count: String(parcel.weightsG.length),
          weights: parcel.weightsG.map(typedKg),
          content: parcel.content,
          declaredValueMillimes: parcel.declaredValueMillimes,
          fragile: parcel.fragile,
          packaging: parcel.packaging,
        },
        service: { code: copy.service, slot: null },
      },
      copy.sender.phone,
    ),
  );
  return "seeded";
}
