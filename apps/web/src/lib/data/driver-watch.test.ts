import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_DRIVER, type DeliveryDriverView } from "./delivery-driver";
import { watchDriver } from "./driver-watch";

const NOW = Date.parse("2026-12-24T13:00:00Z");
const on = (ageMs = 0, lat = 36.8): DeliveryDriverView => ({
  state: "onTheWay",
  firstName: "Sami",
  position: { lat, lng: 10.18, atUtc: new Date(Date.now() - ageMs).toISOString() },
  destination: null,
  canCall: false,
});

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

function start(read: () => Promise<DeliveryDriverView | null>) {
  const page = fakeDoc();
  const published: DeliveryDriverView[] = [];
  const onOver = vi.fn(async () => true);
  const reader = vi.fn(read);
  const stop = watchDriver({
    read: reader,
    publish: (view) => void published.push(view),
    onOver,
    doc: page.doc,
  });
  return { ...page, published, onOver, reader, stop, last: () => published.at(-1) };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

describe("SUI-06 watchDriver", () => {
  it("SUI-06 reads at once, then every 30 s", async () => {
    const w = start(async () => on());
    await pass(0);
    expect(w.reader).toHaveBeenCalledTimes(1);
    await pass(29_999);
    expect(w.reader).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(w.reader).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it("SUI-06 does not read while the tab is hidden, and reads at once when it is visible again", async () => {
    const w = start(async () => on());
    await pass(0);
    w.set("hidden");
    await pass(120_000);
    expect(w.reader).toHaveBeenCalledTimes(1);
    w.set("visible");
    await pass(0);
    expect(w.reader).toHaveBeenCalledTimes(2);
    await pass(30_000);
    expect(w.reader).toHaveBeenCalledTimes(3);
    w.stop();
  });

  it("SUI-06 never overlaps two reads", async () => {
    let answer!: (view: DeliveryDriverView) => void;
    const w = start(() => new Promise((resolve) => (answer = resolve)));
    await pass(90_000);
    w.set("hidden");
    w.set("visible");
    expect(w.reader).toHaveBeenCalledTimes(1);
    answer(on());
    await pass(30_000);
    expect(w.reader).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it("SUI-06 stops for good", async () => {
    let answer!: (view: DeliveryDriverView) => void;
    const w = start(() => new Promise((resolve) => (answer = resolve)));
    w.stop();
    answer(on());
    await pass(600_000);
    expect(w.reader).toHaveBeenCalledTimes(1);
    expect(w.published).toEqual([]);
    expect(w.listeners.size).toBe(0);
  });

  it("SUI-06 keeps the last answer on a failed read, and drops its position after 300 s without a new one", async () => {
    let calls = 0;
    const w = start(async () => {
      if (calls++ > 0) throw new Error("cut");
      return on(60_000);
    });
    await pass(0);
    await pass(60_000);
    expect(w.published).toHaveLength(1);
    expect(w.last()!.position).not.toBeNull();
    await pass(239_999);
    expect(w.last()!.position).not.toBeNull();
    await pass(1);
    expect(w.last()).toMatchObject({ state: "onTheWay", firstName: "Sami", position: null });
    w.stop();
  });

  it("SUI-06 drops the position on time though the clock is set back meanwhile", async () => {
    let calls = 0;
    const w = start(async () => {
      if (calls++ > 0) throw new Error("cut");
      return on();
    });
    await pass(60_000);
    vi.setSystemTime(Date.now() - 60_000);
    await pass(240_000);
    expect(w.last()!.position).toBeNull();
    w.stop();
  });

  it.each([-26 * 86_400_000, 360_000])(
    "SUI-06 shows a fresh answer once, whatever this device's clock says (%i ms off)",
    async (skew) => {
      const w = start(async () => on(skew));
      await pass(1000);
      expect(w.published).toHaveLength(1);
      expect(w.last()!.position).not.toBeNull();
      w.stop();
    },
  );

  it("SUI-06 reads the page again until that works, while the delivery is over", async () => {
    let view: DeliveryDriverView = on();
    const w = start(async () => view);
    w.onOver.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("cut"));
    await pass(0);
    view = NO_DRIVER;
    await pass(30_000);
    expect(w.onOver).toHaveBeenCalledTimes(1);
    await pass(30_000);
    expect(w.onOver).toHaveBeenCalledTimes(2);
    await pass(120_000);
    expect(w.onOver).toHaveBeenCalledTimes(3);
    w.stop();
  });

  it("SUI-06 asks no more once the order or the link is gone, and has the page read again", async () => {
    const w = start(async () => null);
    w.onOver.mockResolvedValueOnce(false);
    await pass(600_000);
    expect(w.reader).toHaveBeenCalledTimes(1);
    expect(w.onOver).toHaveBeenCalledTimes(2);
    expect(w.last()).toEqual(NO_DRIVER);
    w.stop();
  });

  it("SUI-06 says once that the delivery is over, and not when it never started", async () => {
    let view: DeliveryDriverView = NO_DRIVER;
    const w = start(async () => view);
    await pass(30_000);
    expect(w.onOver).not.toHaveBeenCalled();
    view = on();
    await pass(30_000);
    view = NO_DRIVER;
    await pass(120_000);
    expect(w.onOver).toHaveBeenCalledTimes(1);
    expect(w.last()).toEqual(NO_DRIVER);
    w.stop();
  });
});
