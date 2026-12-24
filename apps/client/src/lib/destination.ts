import { canDrawMap } from "@/components/map/street-map-base";
import type { AddressSuggestion } from "@/lib/data/ports";
import { sessionOwner } from "@/lib/data/session";
import { emptyDraft, isDraftLocked, updateDraft } from "@/lib/order/draft";
import { withDelegation, withSuggestion } from "@/lib/order/funnel";
import { mayWriteDraft } from "./prepare-sender";

/** The address typed on home (AC05), with the place picked in the list, if any. */
export type Destination = { text: string; picked: AddressSuggestion | null };

// In memory only: typed on home while the draft waits for its owner's sign-in (GH-143).
let waiting: Destination | null = null;

/** Home opens: what was typed before and never used is dropped, whoever signs in next. */
export function forgetDestination(): void {
  waiting = null;
}

export async function writeDestination(to: Destination): Promise<void> {
  if (isDraftLocked()) {
    waiting = to;
    return;
  }
  const owner = sessionOwner();
  const map = to.picked ? await canDrawMap() : false;
  if (sessionOwner() !== owner || !mayWriteDraft()) return;
  updateDraft((current) => {
    const before = current.recipient.address;
    // Two towns can have the same street name: a picked place is the same one by its pin or délégation.
    const samePlace =
      before.text === to.text &&
      (!to.picked ||
        (before.pin
          ? before.pin.x === to.picked.pin.x && before.pin.y === to.picked.pin.y
          : before.zoneId === (to.picked.zoneId ?? "")));
    if (samePlace) return current;
    // Another address is another recipient: nothing of the one before may go there.
    const { recipient } = emptyDraft();
    const address = !to.picked
      ? withDelegation({ ...recipient.address, text: to.text }, "")
      : map
        ? withSuggestion(recipient.address, to.picked.text, to.picked.pin)
        : withDelegation({ ...recipient.address, text: to.picked.text }, to.picked.zoneId ?? "");
    return { ...current, recipient: { ...recipient, address } };
  });
}

/** After the sign-in, once the draft is back. */
export async function takeWaitingDestination(): Promise<void> {
  const to = waiting;
  waiting = null;
  if (to) await writeDestination(to);
}
