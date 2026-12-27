import type { Pin } from "@fastgo/domain";

/** CMD-02: one place the address search suggests. */
export type AddressSuggestion = {
  name: string;
  /** Quarter and town; may be empty. */
  area: string;
  /** What the address field becomes when picked. */
  text: string;
  pin: Pin;
  /** The served délégation around the pin; null outside every zone. */
  zoneId: string | null;
};

/** "unavailable": the search is off, refused or did not answer; the form says nothing. */
export type AddressSearchAnswer =
  { status: "ok"; suggestions: AddressSuggestion[] } | { status: "unavailable" };
