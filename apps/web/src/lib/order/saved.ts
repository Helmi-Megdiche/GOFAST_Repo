import { usesApi } from "../api/domains";
import type { SavedRecipient } from "../data/address-book";
import { checkZone } from "../data/zones";
import type { Pin } from "./map-pin";
import { type ZoneResult } from "@fastgo/domain";
import { isDraftLocked, loadDraft, updateDraft, type AddressDraft } from "./draft";

/**
 * A saved address used on W11 or W12 (CMD-02). Only its text was saved, so the zone is checked now:
 * an address that left the zone arrives out of zone and the step goes to W17 (R201). It counts as
 * confirmed: the person chose it themselves.
 */
export async function addressDraftFromSaved(
  text: string,
  landmark: string,
  pin?: Pin | null,
): Promise<AddressDraft> {
  if (usesApi("pricing")) {
    // Api (GH-158): the book stores no délégation, so it is picked by hand, never guessed. A saved
    // pin decides it (R201): the form runs that zone check.
    const draft = { text, landmark, confirmed: false, pin: null, zone: null };
    return pin ? { ...draft, pin, pinText: text.trim(), zoneId: undefined } : draft;
  }
  return { ...confirmedText(text, await checkZone(text)), landmark };
}

/**
 * The fields of an address the person chose by its text: confirmed, no pin, with its zone result. The
 * address field uses it when a suggestion is picked and the saved-address pick uses it too, so both
 * end in the same draft state (the plan's `seedFromHome` path leaves an address unconfirmed, which a
 * saved address must not be).
 */
export const confirmedText = (text: string, zone: ZoneResult | null) => ({
  text,
  confirmed: true,
  pin: null,
  zone,
});

/**
 * "Lui envoyer un colis" (C08): the recipient of the draft is this saved recipient; the sender is
 * untouched. The instructions (a door code) belonged to the person before: they go. A draft that waits
 * for an order answer, or for its account, is not touched (R202, GH-143): /commander opens it as it is.
 */
export async function seedFromSavedRecipient(recipient: SavedRecipient): Promise<void> {
  const address = await addressDraftFromSaved(recipient.address, recipient.landmark, recipient.pin);
  if (isDraftLocked() || loadDraft()?.pendingSubmit) return;
  updateDraft((draft) => ({
    ...draft,
    recipient: {
      ...draft.recipient,
      address,
      name: recipient.name,
      phone: recipient.phone,
      instructions: "",
      smsLanguage: recipient.locale,
      save: false,
    },
  }));
}
