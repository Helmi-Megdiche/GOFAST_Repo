import { usesApi } from "@/lib/api/domains";
import { addressBookPort, pricingPort, profilePort } from "@/lib/data";
import { sessionOwner, type Session } from "@/lib/data/session";
import { now } from "@/lib/order/clock";
import {
  addressMark,
  isDraftLocked,
  loadDraft,
  updateDraft,
  withSenderPhone,
  type OrderDraft,
} from "@/lib/order/draft";
import { exampleAvailableSlots } from "@/lib/order/example-data";
import { addressDraftFromSaved } from "@/lib/order/saved";
import { isSlotInFuture, withPinCheck } from "@fastgo/domain";

export const PREPARE_BUDGET_MS = 3_000;

/** A draft that waits for an order answer, or for its account, is never touched (R202, GH-143). */
export const mayWriteDraft = () => !isDraftLocked() && !loadDraft()?.pendingSubmit;

const noAddress = ({ sender: { address } }: OrderDraft) =>
  !address.text && !address.zoneId && !address.pin;

/**
 * APP-02: fills the empty sender fields from the account and its first saved address, so a customer
 * with a pinned one starts at "Où va-t-il ?" (AC05). Every read may fail: the form is then filled by
 * hand. An answer after the budget is dropped, and one that lands after this person signed out: the
 * phone may already be somebody else's.
 */
export async function prepareSender(session: Session): Promise<void> {
  if (!mayWriteDraft()) return;
  let late = false;
  const write = (change: (draft: OrderDraft) => OrderDraft) => {
    if (!late && sessionOwner() === session.userId && mayWriteDraft()) updateDraft(change);
  };

  write((draft) => {
    if (draft.sender.slot && isSlotInFuture(draft.sender.slot, now())) return draft;
    return { ...draft, sender: { ...draft.sender, slot: exampleAvailableSlots(now())[0] ?? null } };
  });

  async function person() {
    const profile = await profilePort().get(session);
    write((draft) => {
      const named = {
        ...draft,
        sender: { ...draft.sender, name: draft.sender.name || (profile.name?.trim() ?? "") },
      };
      return named.sender.phone || !profile.phone ? named : withSenderPhone(named, profile.phone);
    });
  }

  async function place() {
    const draft = loadDraft();
    if (draft && !noAddress(draft)) return;
    const saved = (await addressBookPort().list(session)).addresses[0];
    if (!saved || late) return;
    let address = await addressDraftFromSaved(
      saved.text,
      saved.landmark,
      saved.pin,
      saved.zoneId,
    );
    // On the API a pin decides the délégation (R201), else the saved one; without that answer the
    // form runs the check.
    if (usesApi("pricing") && (address.pin || address.zoneId)) {
      const zone = await pricingPort().checkZone(address);
      if (zone.status === "in-zone" || zone.status === "out-of-zone")
        address = address.pin ? withPinCheck(address, zone) : { ...address, zone };
    }
    write((latest) =>
      noAddress(latest)
        ? {
            ...latest,
            sender: {
              ...latest.sender,
              address: { ...address, prefilledMark: addressMark(address) },
            },
          }
        : latest,
    );
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([person(), place()]),
    new Promise<void>((done) => {
      timer = setTimeout(done, PREPARE_BUDGET_MS);
    }),
  ]);
  late = true;
  clearTimeout(timer);
}
