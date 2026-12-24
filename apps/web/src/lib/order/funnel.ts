import { PRICE_LINES, type LineAmount, type PriceLine, type ServiceCode } from "@fastgo/domain";
import type { Catalog, QuoteAnswer } from "../data/ports";
import { MIN_ADDRESS_TEXT, type AddressDraft, type DraftQuote, type OrderDraft } from "./draft";
import { roundPin, type Pin } from "./map-pin";
import type { ZoneResult } from "@fastgo/domain";
import { servicesOffered } from "./steps";

/** GH-158: what W11 to W15 show on the API, from the catalog and the quote. No amount is made here. */

export { MIN_ADDRESS_TEXT };

/** The address as typed next to its délégation or pin: the text never changes either. */
export function typedAddress(address: AddressDraft, text: string): AddressDraft {
  const located = address.zoneId != null || address.pin != null;
  return { ...address, text, confirmed: located && text.trim().length >= MIN_ADDRESS_TEXT };
}

/** A délégation picked by hand: the pin goes, it may be elsewhere (CMD-02). "" takes it away. */
export function withDelegation(address: AddressDraft, zoneId: string): AddressDraft {
  const picked = {
    ...address,
    zoneId: zoneId || undefined,
    zone: null,
    pin: null,
    pinText: undefined,
    suggested: undefined,
  };
  return typedAddress(picked, picked.text);
}

/** A pin placed, moved or removed: the zone has to be checked again. */
export function withPin(address: AddressDraft, pin: Pin | null): AddressDraft {
  const pinText = (pin && address.text.trim()) || undefined;
  const next = { ...address, pin: pin && roundPin(pin), pinText, zone: null, suggested: undefined };
  return typedAddress(next, next.text);
}

/** A suggestion picked with the map there: its pin, still to be moved to the door. */
export function withSuggestion(address: AddressDraft, text: string, pin: Pin): AddressDraft {
  return { ...withPin({ ...address, text }, pin), suggested: true };
}

/** A street finished after its pin (none was typed when it was placed) is the pin's street. */
export function withPinText(address: AddressDraft): AddressDraft {
  const text = address.text.trim();
  return address.pin && !address.pinText && text ? { ...address, pinText: text } : address;
}

/** Another street than the one the pin was placed for: R209 must not trust the pin unseen. */
export const pinToCheck = (address: AddressDraft): boolean =>
  address.pin != null && Boolean(address.pinText) && address.pinText !== address.text.trim();

/** The pin decides the délégation (R201): the one the check answered, none out of zone. */
export function withPinCheck(address: AddressDraft, zone: ZoneResult): AddressDraft {
  const zoneId = zone.status === "in-zone" ? zone.zone : undefined;
  return typedAddress({ ...address, zoneId, zone }, address.text);
}

/** The governorates the catalogs translate; any other shows the API's name. */
const GOVERNORATES = {
  Ariana: "ariana",
  "Ben Arous": "benArous",
  Manouba: "manouba",
  Tunis: "tunis",
} as const;
export type GovernorateKey = (typeof GOVERNORATES)[keyof typeof GOVERNORATES];

const isGovernorate = (name: string): name is keyof typeof GOVERNORATES =>
  Object.hasOwn(GOVERNORATES, name);

type Zone = Catalog["zones"][number];

const nameIn = (zone: Zone, locale: string) =>
  locale === "ar" ? zone.nameAr : locale === "en" ? zone.nameEn : zone.name;

/** The délégation in the page's language; `fallback` is the API's name when the catalog lacks it. */
export function zoneName(
  catalog: Catalog | null,
  id: string,
  locale: string,
  fallback: string,
): string {
  const zone = catalog?.zones.find((item) => item.id === id);
  return zone ? nameIn(zone, locale) : fallback;
}

/** The select's option groups, by governorate, both levels sorted for the language. */
export function delegationGroups(
  zones: Catalog["zones"],
  locale: string,
  governorate: (key: GovernorateKey) => string,
) {
  const collator = new Intl.Collator(locale);
  const groups = new Map<string, { id: string; label: string }[]>();
  for (const zone of zones) {
    const label = isGovernorate(zone.governorate)
      ? governorate(GOVERNORATES[zone.governorate])
      : zone.governorate;
    const list = groups.get(label) ?? [];
    list.push({ id: zone.id, label: nameIn(zone, locale) });
    groups.set(label, list);
  }
  return [...groups]
    .map(([label, list]) => ({
      label,
      zones: list.sort((a, b) => collator.compare(a.label, b.label)),
    }))
    .sort((a, b) => collator.compare(a.label, b.label));
}

/** "disabled": cannot be ticked. "blocking": ticked already, so it must be unticked to continue. */
export type OptionState = "ok" | "disabled" | "blocking";

export function missingOptions(
  catalog: Catalog | null,
  parcel: Pick<OrderDraft["parcel"], "fragile" | "packaging">,
): { fragile: OptionState; packaging: OptionState } {
  const state = (priced: boolean, ticked: boolean): OptionState =>
    priced ? "ok" : ticked ? "blocking" : "disabled";
  if (!catalog) return { fragile: "ok", packaging: "ok" };
  return {
    fragile: state(catalog.fragileFeeMillimes != null, parcel.fragile),
    packaging: state(
      catalog.offers.some((offer) => offer.packagingMillimes != null),
      parcel.packaging,
    ),
  };
}

/** Whether a W14 card asks for a quote, and if not, why. */
export type ServiceCard = "quote" | "notOffered" | "notAvailable" | "noPackaging";

export function serviceCard(
  draft: OrderDraft,
  service: ServiceCode,
  catalog: Catalog,
): ServiceCard {
  const offer = catalog.offers.find((item) => item.code === service);
  if (!offer) return "notAvailable";
  const offered = servicesOffered(draft.sender.address.zone, draft.recipient.address.zone);
  if (!offered.includes(service)) return "notOffered";
  if (draft.parcel.packaging && offer.packagingMillimes == null) return "noPackaging";
  return "quote";
}

/** One price line to show; `amount` null: the API names no amount for it ([PRIX]). */
export type PriceRow = { kind: PriceLine; amount: LineAmount | null };

export function priceRows(quote: DraftQuote): PriceRow[] {
  return PRICE_LINES.flatMap((kind): PriceRow[] => {
    const amount = quote.lines[kind];
    if (amount) return [{ kind, amount }];
    return quote.api?.unpricedLines.includes(kind) ? [{ kind, amount: null }] : [];
  });
}

/** The label of the total: "TTC" only when the API says so. A mock total is TTC. */
export function totalLabel(quote: DraftQuote): "total" | "totalPlain" | "totalHt" {
  if (!quote.api || quote.api.taxBasis === "ttc") return "total";
  return quote.api.taxBasis === "ht" ? "totalHt" : "totalPlain";
}

type ZoneSides = Extract<QuoteAnswer, { status: "zoneRefused" }>["sides"];

/** The draft after a quote refused an address (R201: out of zone goes to W17 before any price). */
export function withZoneRefusal(draft: OrderDraft, sides: ZoneSides): OrderDraft {
  const refused = (address: AddressDraft, reason: ZoneSides["departure"]): AddressDraft => {
    if (reason === "outOfZone") return { ...address, zone: { status: "out-of-zone" } };
    if (reason !== "addressUnconfirmed") return address;
    return { ...address, zoneId: undefined, pin: null, zone: null, confirmed: false };
  };
  return {
    ...draft,
    sender: { ...draft.sender, address: refused(draft.sender.address, sides.departure) },
    recipient: { ...draft.recipient, address: refused(draft.recipient.address, sides.arrival) },
  };
}

// The step to say "choose the délégation" on, kept in memory only, like a refusal handed to W15.
let unconfirmed: "sender" | "recipient" | null = null;

export function handOffUnconfirmed(step: "sender" | "recipient"): void {
  unconfirmed = step;
}

export function peekUnconfirmed(): "sender" | "recipient" | null {
  return unconfirmed;
}

export function clearUnconfirmed(): void {
  unconfirmed = null;
}
