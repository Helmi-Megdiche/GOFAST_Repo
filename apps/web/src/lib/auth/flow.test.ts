import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearGoogleNotice,
  currentFlow,
  endFlow,
  GOOGLE_FLOW_TTL_MS,
  googleNotice,
  handoffGoogleFlow,
  holdGoogleFlow,
  setGoogleNotice,
  startFlow,
} from "./flow";

const token = () =>
  startFlow({ kind: "googleToken", credential: "fake.token", linkRequired: false, next: "" });

describe("the Google token held in memory (S1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    endFlow();
    clearGoogleNotice();
  });
  afterEach(() => vi.useRealTimers());

  it("is dropped once the last page that holds it unmounts", () => {
    token();
    const release = holdGoogleFlow();
    release();
    vi.runAllTimers();
    expect(currentFlow()).toBeNull();
  });

  it("survives a planned hop to the next page, but not the next unplanned leave", () => {
    token();
    const first = holdGoogleFlow();
    handoffGoogleFlow();
    first();
    const second = holdGoogleFlow();
    vi.runAllTimers();
    expect(currentFlow()?.kind).toBe("googleToken");
    second();
    vi.runAllTimers();
    expect(currentFlow()).toBeNull();
  });

  it("survives a strict-mode remount", () => {
    token();
    holdGoogleFlow()();
    holdGoogleFlow();
    vi.runAllTimers();
    expect(currentFlow()?.kind).toBe("googleToken");
  });

  it("does not touch another kind of flow", () => {
    startFlow({ kind: "reset", phone: "+21655123456", next: "" });
    holdGoogleFlow()();
    vi.runAllTimers();
    expect(currentFlow()?.kind).toBe("reset");
  });

  it("expires after 50 minutes", () => {
    token();
    vi.advanceTimersByTime(GOOGLE_FLOW_TTL_MS - 1000);
    expect(currentFlow()?.kind).toBe("googleToken");
    vi.advanceTimersByTime(2000);
    expect(currentFlow()).toBeNull();
  });

  it("the notice is read until cleared", () => {
    setGoogleNotice("expired");
    expect(googleNotice()).toBe("expired");
    expect(googleNotice()).toBe("expired");
    clearGoogleNotice();
    expect(googleNotice()).toBeNull();
  });
});
