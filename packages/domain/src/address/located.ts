import type { ZoneResult } from "../zones";
import { roundPin, type Pin } from "./pin";

/** CMD-02: an address as typed, with what locates it. An order's address draft is one. */
export interface LocatedAddress {
  text: string;
  /** Enough text, and a délégation or a pin. */
  confirmed: boolean;
  pin: Pin | null;
  zone: ZoneResult | null;
  /** The picked délégation (GH-158). */
  zoneId?: string;
  /** The street the pin was placed for; another one asks to check the pin. Absent: none typed yet. */
  pinText?: string;
  /** The pin is a suggestion's, not yet moved: ask to move it to the door. */
  suggested?: boolean;
}

/** The shortest address text that counts. */
export const MIN_ADDRESS_TEXT = 3;

/** The address as typed next to its délégation or pin: the text never changes either. */
export function typedAddress<A extends LocatedAddress>(address: A, text: string): A {
  const located = address.zoneId != null || address.pin != null;
  return { ...address, text, confirmed: located && text.trim().length >= MIN_ADDRESS_TEXT };
}

/** A délégation picked by hand: the pin goes, it may be elsewhere (CMD-02). "" takes it away. */
export function withDelegation<A extends LocatedAddress>(address: A, zoneId: string): A {
  const picked = {
    ...address,
    zoneId: zoneId || undefined,
    zone: null,
    pin: null,
    pinText: undefined,
    suggested: undefined,
  };
  return typedAddress<A>(picked, picked.text);
}

/** A pin placed, moved or removed: the zone has to be checked again. */
export function withPin<A extends LocatedAddress>(address: A, pin: Pin | null): A {
  const pinText = (pin && address.text.trim()) || undefined;
  const next = { ...address, pin: pin && roundPin(pin), pinText, zone: null, suggested: undefined };
  return typedAddress<A>(next, next.text);
}

/** A suggestion picked with the map there: its pin, still to be moved to the door. */
export function withSuggestion<A extends LocatedAddress>(address: A, text: string, pin: Pin): A {
  return { ...withPin<A>({ ...address, text }, pin), suggested: true };
}

/** A street finished after its pin (none was typed when it was placed) is the pin's street. */
export function withPinText<A extends LocatedAddress>(address: A): A {
  const text = address.text.trim();
  return address.pin && !address.pinText && text ? { ...address, pinText: text } : address;
}

/** Another street than the one the pin was placed for: R209 must not trust the pin unseen. */
export const pinToCheck = (address: LocatedAddress): boolean =>
  address.pin != null && Boolean(address.pinText) && address.pinText !== address.text.trim();

/** The pin decides the délégation (R201): the one the check answered, none out of zone. */
export function withPinCheck<A extends LocatedAddress>(address: A, zone: ZoneResult): A {
  const zoneId = zone.status === "in-zone" ? zone.zone : undefined;
  return typedAddress<A>({ ...address, zoneId, zone }, address.text);
}
