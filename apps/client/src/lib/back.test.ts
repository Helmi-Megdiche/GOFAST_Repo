import { afterEach, describe, expect, it } from "vitest";
import { canGoBack, setBackStep } from "./back";

const at = (path: string, idx: number) => window.history.replaceState({ idx }, "", path);

afterEach(() => setBackStep(null));

describe("APP-02: Android Back", () => {
  it("goes back from a screen that has one before it", () => {
    at("/fr/commander/colis", 3);
    expect(canGoBack()).toBe(true);
    at("/fr/commander/colis", 0);
    expect(canGoBack()).toBe(false);
  });

  it("leaves the app from home, even with an order's steps in the history", () => {
    for (const home of ["/fr", "/ar", "/en/"]) {
      at(home, 7);
      expect(canGoBack()).toBe(false);
    }
  });

  it("leaves the step first", () => {
    at("/fr", 0);
    setBackStep(() => undefined);
    expect(canGoBack()).toBe(true);
  });
});
