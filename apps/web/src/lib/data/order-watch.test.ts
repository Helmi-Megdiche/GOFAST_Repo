import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchOrder } from "./order-watch";

/** The part of `document` the watch uses. */
function fakeDoc() {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: "visible" as "visible" | "hidden",
    addEventListener: (_: string, fn: () => void) => void listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => void listeners.delete(fn),
  };
  const set = (state: "visible" | "hidden") => {
    doc.visibilityState = state;
    listeners.forEach((fn) => fn());
  };
  return { doc, set, listeners };
}

function start(answer: () => Promise<unknown> = async () => true) {
  const page = fakeDoc();
  const state = { popUp: false };
  const refresh = vi.fn(answer);
  const stop = watchOrder({ refresh, blocked: () => state.popUp, doc: page.doc });
  return { ...page, state, refresh, stop };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("GH-616 watchOrder", () => {
  it("GH-616 reads every 30 s, not at once: the page has just read the order", async () => {
    const w = start();
    await pass(29_999);
    expect(w.refresh).not.toHaveBeenCalled();
    await pass(1);
    expect(w.refresh).toHaveBeenCalledTimes(1);
    await pass(30_000);
    expect(w.refresh).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it("GH-616 does not read while hidden, and reads at once when visible again", async () => {
    const w = start();
    w.set("hidden");
    await pass(120_000);
    expect(w.refresh).not.toHaveBeenCalled();
    w.set("visible");
    await pass(0);
    expect(w.refresh).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it("GH-616 never two reads at a time", async () => {
    let done = () => {};
    const w = start(() => new Promise<void>((resolve) => (done = resolve)));
    await pass(30_000);
    w.set("visible");
    await pass(120_000);
    expect(w.refresh).toHaveBeenCalledTimes(1);
    done();
    await pass(30_000);
    expect(w.refresh).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it("GH-616 reads nothing while a pop-up is open", async () => {
    const w = start();
    w.state.popUp = true;
    await pass(60_000);
    w.set("visible");
    await pass(0);
    expect(w.refresh).not.toHaveBeenCalled();
    w.state.popUp = false;
    await pass(30_000);
    expect(w.refresh).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it("GH-616 a read that throws is tried again", async () => {
    const w = start(async () => {
      throw new Error("offline");
    });
    await pass(60_000);
    expect(w.refresh).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it("GH-616 stops: no timer and no listener left", async () => {
    const w = start();
    w.stop();
    await pass(120_000);
    expect(w.refresh).not.toHaveBeenCalled();
    expect(w.listeners.size).toBe(0);
  });
});
