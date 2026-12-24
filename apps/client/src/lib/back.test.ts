import { afterEach, describe, expect, it } from "vitest";
import { backStepWhenDirect, canGoBack, leaveStep, setBackStep } from "./back";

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

describe("APP-05: a screen opened directly", () => {
  it("APP-05 Android Back goes where the screen says; with a history it pops as usual", () => {
    let went = 0;
    at("/fr/compte/commandes/FG-5A1C-0701", 0);
    const undo = backStepWhenDirect(() => (went += 1));
    expect(canGoBack()).toBe(true);
    expect(leaveStep()).toBe(true);
    expect(went).toBe(1);
    undo();
    expect(canGoBack()).toBe(false);

    at("/fr/compte/commandes/FG-5A1C-0701", 2);
    backStepWhenDirect(() => (went += 1));
    expect(leaveStep()).toBe(false);
  });
});
