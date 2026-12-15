import { describe, expect, it } from "vitest";
import { createRequestKeys } from "./request-keys";

/** ESP-06 (GH-33) S1: one Idempotency-Key per attempt, not one per content (ADR-6, RV-39). */
describe("request keys", () => {
  const counter = () => {
    let n = 0;
    return () => `key-${++n}`;
  };

  it("the same request sent again (a lost answer, a cut) reuses its key; a changed one gets a new key", () => {
    const keys = createRequestKeys(counter());
    const first = keys.keyFor("OK");
    expect(keys.keyFor("OK")).toBe(first);
    expect(keys.keyFor("OK, merci")).not.toBe(first);
  });

  it("S1: after a success the key is forgotten, so the same text sent later is a new request", () => {
    const keys = createRequestKeys(counter());
    const first = keys.keyFor("OK");
    keys.forget("OK");
    const second = keys.keyFor("OK");
    expect(second).not.toBe(first);
    expect(keys.keyFor("OK")).toBe(second);
  });

  it("forgetting one request keeps the key of another", () => {
    const keys = createRequestKeys(counter());
    const a = keys.keyFor("a");
    const b = keys.keyFor("b");
    keys.forget("a");
    expect(keys.keyFor("b")).toBe(b);
    expect(keys.keyFor("a")).not.toBe(a);
  });
});
