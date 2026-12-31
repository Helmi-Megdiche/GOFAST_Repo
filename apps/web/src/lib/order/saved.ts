import { usesApi } from "../api/domains";
import type { SavedRecipient } from "../data/address-book";
import { checkZone } from "../data/zones";
import { typedAddress, type ZoneResult, type Pin } from "@fastgo/domain";
import { isDraftLocked, loadDraft, updateDraft, type AddressDraft } from "./draft";

/**
 * A saved address used on W11 or W12 (CMD-02). No zone was saved with it, so it is checked now:
 * an address that left the zone arrives out of zone and the step goes to W17 (R201). It counts as
 * confirmed: the person chose it themselves.
 */
export async function addressDraftFromSaved(
  text: string,
  landmark: string,
  pin?: Pin | null,
  zoneId?: string | null,
): Promise<AddressDraft> {
  if (usesApi("pricing")) {
    // Api (GH-158): a saved pin decides the délégation (R201), else the saved one does; either way
    // the form runs the zone check. With neither, it is picked by hand, never guessed.
    const draft = { text, landmark, confirmed: false, pin: null, zone: null };
    if (pin) return { ...draft, pin, pinText: text.trim(), zoneId: undefined };
    return zoneId ? typedAddress({ ...draft, zoneId }, text) : draft;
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
  const address = await addressDraftFromSaved(
    recipient.address,
    recipient.landmark,
    recipient.pin,
    recipient.zoneId,
  );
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
