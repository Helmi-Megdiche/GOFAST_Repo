import { describe, expect, it } from "vitest";
import {
  pinToCheck,
  typedAddress,
  withDelegation,
  withPin,
  withPinCheck,
  withPinText,
  withSuggestion,
  type LocatedAddress,
} from "./located";

// CMD-02 (GH-158, GH-163): the address with its délégation or pin.
const PIN = { x: 10.181, y: 36.7985 };
const OTHER = { x: 10.182, y: 36.7991 };
const address = (over: Partial<LocatedAddress> = {}): LocatedAddress => ({
  text: "",
  confirmed: false,
  pin: null,
  zone: null,
  ...over,
});
const inZone = { status: "in-zone" as const, services: ["standard" as const], zone: "arrival" };

describe("an address with a délégation", () => {
  it("an address is confirmed with a délégation and at least 3 characters", () => {
    expect(typedAddress(address({ zoneId: "t1" }), "12").confirmed).toBe(false);
    expect(typedAddress(address({ zoneId: "t1" }), "12 rue").confirmed).toBe(true);
    expect(typedAddress(address(), "12 rue").confirmed).toBe(false);
    // Typing never moves the délégation.
    expect(typedAddress(address({ zoneId: "t1" }), "12 rue").zoneId).toBe("t1");
  });
});

describe("CMD-02: a picked suggestion", () => {
  const start = address({ text: "rue de" });
  const pin = { x: 10.180512345, y: 36.798812345 };

  it("CMD-02: fills the text, rounds its pin and asks to move it", () => {
    expect(withSuggestion(start, "Rue de Rome, Tunis", pin)).toMatchObject({
      text: "Rue de Rome, Tunis",
      pin: { x: 10.180512, y: 36.798812 },
      pinText: "Rue de Rome, Tunis",
      suggested: true,
      confirmed: true,
    });
  });

  it("CMD-02: a pin moved by hand or a délégation picked no longer asks", () => {
    const picked = withSuggestion(start, "Rue de Rome", pin);
    expect(withPin(picked, { x: 10.2, y: 36.8 }).suggested).toBeUndefined();
    expect(withDelegation(picked, "a").suggested).toBeUndefined();
  });
});

describe("the address with a pin", () => {
  it("keeps the pin while typing, and is confirmed by a pin or a délégation with enough text", () => {
    expect(typedAddress(address({ pin: PIN }), "Rue de Rome")).toMatchObject({
      pin: PIN,
      confirmed: true,
    });
    expect(typedAddress(address({ pin: PIN }), "Ru").confirmed).toBe(false);
    expect(typedAddress(address(), "Rue de Rome").confirmed).toBe(false);
  });

  it("asks to check the pin once the street is another one", () => {
    const placed = withPin(address({ text: "Rue de Rome" }), PIN);
    expect(pinToCheck(placed)).toBe(false);
    const moved = typedAddress(placed, "Avenue de Carthage");
    expect(pinToCheck(moved)).toBe(true);
    expect(pinToCheck(typedAddress(moved, "Rue de Rome "))).toBe(false);
    expect(pinToCheck(withPin(moved, OTHER))).toBe(false);
    expect(pinToCheck(withDelegation(moved, "arrival"))).toBe(false);
  });

  it("takes the first finished street as the pin's when none was typed before it", () => {
    const placed = withPin(address(), PIN);
    const typed = withPinText(typedAddress(placed, "Rue de Rome"));
    expect(pinToCheck(typed)).toBe(false);
    expect(pinToCheck(withPinText(typedAddress(typed, "Avenue de Carthage")))).toBe(true);
  });

  it("stores a placed pin rounded and unchecked", () => {
    const placed = withPin(address({ text: "Rue de Rome", zoneId: "departure", zone: inZone }), {
      x: 10.18100049,
      y: 36.79850049,
    });
    expect(placed).toMatchObject({ pin: PIN, zone: null, confirmed: true });
  });

  it("takes the délégation the pin's check answers, none out of zone", () => {
    const placed = address({ text: "Rue de Rome", pin: PIN, zoneId: "departure" });
    expect(withPinCheck(placed, inZone)).toMatchObject({ zoneId: "arrival", zone: inZone });
    const out = withPinCheck(placed, { status: "out-of-zone" });
    expect(out.zoneId).toBeUndefined();
    expect(out).toMatchObject({ pin: PIN, confirmed: true });
  });

  it("drops the pin when a délégation is picked by hand", () => {
    const picked = withDelegation(address({ text: "Rue de Rome", pin: PIN }), "departure");
    expect(picked).toMatchObject({ pin: null, zoneId: "departure", zone: null, confirmed: true });
  });
});
