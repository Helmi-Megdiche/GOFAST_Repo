import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import { toOrderCreate } from "../api/order-create";
import { loadDraft, saveDraft, type AddressDraft, type OrderDraft } from "./draft";
import {
  pinToCheck,
  typedAddress,
  withDelegation,
  withPin,
  withPinCheck,
  withPinText,
  withZoneRefusal,
} from "./funnel";
import { buildOrderRequest } from "./request";
import { quoteAskOf, quoteMatches, redirectFor } from "./steps";
import { apiReadyDraft, ARRIVAL_ID, DEPARTURE_ID } from "./test-draft";

// CMD-02 (GH-163): the map pin in the draft, the quote and the order.
const T0 = Date.parse("2026-11-04T08:30:00Z");
const PIN = { x: 10.181, y: 36.7985 };
const OTHER = { x: 10.182, y: 36.7991 };
const address = (over: Partial<AddressDraft> = {}): AddressDraft => ({
  text: "",
  confirmed: false,
  pin: null,
  zone: null,
  landmark: "",
  ...over,
});
const inZone = { status: "in-zone" as const, services: ["standard" as const], zone: ARRIVAL_ID };

/** Both sides pinned, and the quote asked with these pins. */
function pinnedDraft(): OrderDraft {
  const base = apiReadyDraft(T0);
  const draft: OrderDraft = {
    ...base,
    sender: { ...base.sender, address: { ...base.sender.address, pin: PIN } },
    recipient: { ...base.recipient, address: { ...base.recipient.address, pin: OTHER } },
  };
  const input = quoteAskOf(draft)!.input;
  return {
    ...draft,
    quote: {
      ...draft.quote!,
      input,
      api: { ...draft.quote!.api!, departurePin: PIN, arrivalPin: OTHER },
    },
  };
}

beforeEach(() => {
  useMemoryStorage();
  vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
});

describe("the address with a pin", () => {
  it("CMD-02 R209: a recipient saved with a pin of another street is saved without it", () => {
    const draft = pinnedDraft();
    const order = (pinText: string) => {
      const { address: at } = draft.recipient;
      const recipient = { ...draft.recipient, save: true, address: { ...at, pinText } };
      return toOrderCreate(buildOrderRequest({ ...draft, recipient }, true)!).recipient;
    };
    expect(order("Rue d'avant")).toMatchObject({ save: true, save_pin: false });
    expect(order(draft.recipient.address.text.trim()).save_pin).toBeUndefined();
  });

  it("keeps the pin while typing, and is confirmed by a pin or a délégation with enough text", () => {
    expect(typedAddress(address({ pin: PIN }), "Rue de Rome")).toMatchObject({
      pin: PIN,
      confirmed: true,
    });
    expect(typedAddress(address({ pin: PIN }), "Ru").confirmed).toBe(false);
    expect(typedAddress(address(), "Rue de Rome").confirmed).toBe(false);
  });

  it("asks to check the pin once the street is another one, also after a reload", () => {
    const placed = withPin(address({ text: "Rue de Rome" }), PIN);
    expect(pinToCheck(placed)).toBe(false);
    const moved = typedAddress(placed, "Avenue de Carthage");
    expect(pinToCheck(moved)).toBe(true);
    expect(pinToCheck(typedAddress(moved, "Rue de Rome "))).toBe(false);
    expect(pinToCheck(withPin(moved, OTHER))).toBe(false);
    expect(pinToCheck(withDelegation(moved, ARRIVAL_ID))).toBe(false);
    const draft = pinnedDraft();
    saveDraft({ ...draft, sender: { ...draft.sender, address: { ...moved, zone: inZone } } }, T0);
    expect(pinToCheck(loadDraft(T0)!.sender.address)).toBe(true);
  });

  it("takes the first finished street as the pin's when none was typed before it", () => {
    const placed = withPin(address(), PIN);
    const typed = withPinText(typedAddress(placed, "Rue de Rome"));
    expect(pinToCheck(typed)).toBe(false);
    expect(pinToCheck(withPinText(typedAddress(typed, "Avenue de Carthage")))).toBe(true);
  });

  it("stores a placed pin rounded and unchecked", () => {
    const placed = withPin(address({ text: "Rue de Rome", zoneId: DEPARTURE_ID, zone: inZone }), {
      x: 10.18100049,
      y: 36.79850049,
    });
    expect(placed).toMatchObject({ pin: PIN, zone: null, confirmed: true });
  });

  it("takes the délégation the pin's check answers, none out of zone", () => {
    const placed = address({ text: "Rue de Rome", pin: PIN, zoneId: DEPARTURE_ID });
    expect(withPinCheck(placed, inZone)).toMatchObject({ zoneId: ARRIVAL_ID, zone: inZone });
    const out = withPinCheck(placed, { status: "out-of-zone" });
    expect(out.zoneId).toBeUndefined();
    expect(out).toMatchObject({ pin: PIN, confirmed: true });
  });

  it("drops the pin when a délégation is picked by hand", () => {
    const picked = withDelegation(address({ text: "Rue de Rome", pin: PIN }), DEPARTURE_ID);
    expect(picked).toMatchObject({ pin: null, zoneId: DEPARTURE_ID, zone: null, confirmed: true });
  });

  it("clears the pin of an address the quote did not confirm", () => {
    const after = withZoneRefusal(pinnedDraft(), { departure: "addressUnconfirmed" });
    expect(after.sender.address).toMatchObject({ pin: null, confirmed: false });
    expect(after.recipient.address.pin).toEqual(OTHER);
  });
});

describe("a saved draft on the API", () => {
  const withSender = (sender: AddressDraft) => {
    const base = apiReadyDraft(T0);
    saveDraft({ ...base, sender: { ...base.sender, address: sender } }, T0);
    return loadDraft(T0)!.sender.address;
  };

  it("drops a mock pin, keeps a real one with no délégation", () => {
    const mock = withSender(address({ text: "Rue", confirmed: true, pin: { x: 0.4, y: 0.6 } }));
    expect(mock).toMatchObject({ pin: null, confirmed: false, zone: null });
    const real = address({
      text: "Rue",
      confirmed: true,
      pin: PIN,
      zone: { status: "out-of-zone" },
    });
    expect(withSender(real)).toEqual(real);
  });
});

describe("the quote and the order of pinned addresses", () => {
  it("matches the quote on the pins alone for a pinned side", () => {
    const draft = pinnedDraft();
    expect(quoteMatches(draft)).toBe(true);
    const sender = (next: Partial<AddressDraft>) => ({
      ...draft,
      sender: { ...draft.sender, address: { ...draft.sender.address, ...next } },
    });
    // The server resolves the zone from the pin: the draft's délégation is not compared.
    expect(quoteMatches(sender({ zoneId: ARRIVAL_ID }))).toBe(true);
    expect(quoteMatches(sender({ pin: OTHER }))).toBe(false);
    // The pin was taken off: the quote was priced on it.
    expect(quoteMatches(sender({ pin: null }))).toBe(false);
  });

  it("sends the pins and no zone_id in the order", () => {
    const body = toOrderCreate(buildOrderRequest(pinnedDraft(), true)!);
    expect(body.sender.address).toMatchObject({ pin: PIN });
    expect(body.recipient.address).toMatchObject({ pin: OTHER });
    expect(body.sender.address).not.toHaveProperty("zone_id");
    expect(body.recipient.address).not.toHaveProperty("zone_id");
  });

  it("sends the délégation and no pin without one", () => {
    const body = toOrderCreate(buildOrderRequest(apiReadyDraft(T0), true)!);
    expect(body.sender.address).toMatchObject({ zone_id: DEPARTURE_ID });
    expect(body.sender.address).not.toHaveProperty("pin");
  });

  it("goes to W17 for an out of zone pin", () => {
    const base = pinnedDraft();
    const draft: OrderDraft = {
      ...base,
      sender: {
        ...base.sender,
        address: { ...base.sender.address, zoneId: undefined, zone: { status: "out-of-zone" } },
      },
    };
    expect(redirectFor(draft, "review", T0)).toBe("outOfZone");
  });
});
