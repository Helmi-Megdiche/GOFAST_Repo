import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "fg.labelFormat.v1";
let store: Map<string, string>;
let blocked: boolean;

/** A fresh page: the module keeps what this tab chose. */
const page = async () => {
  vi.resetModules();
  return import("./label-format");
};

beforeEach(() => {
  store = new Map();
  blocked = false;
  const guard = () => {
    if (blocked) throw new Error("blocked");
  };
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => (guard(), store.get(key) ?? null),
      setItem: (key: string, value: string) => (guard(), void store.set(key, value)),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("PRO-06 BO-08: the label format remembered on this device", () => {
  it("PRO-06: nothing, a broken or an unknown value means A6", async () => {
    const { readLabelFormat } = await page();
    expect(readLabelFormat()).toBe("a6");
    for (const raw of ["{", '"a4"', "150", "null", '"THERMAL"']) {
      store.set(KEY, raw);
      expect(readLabelFormat(), raw).toBe("a6");
    }
  });

  it("PRO-06: the choice is read back by another page", async () => {
    (await page()).writeLabelFormat("thermal");
    expect(store.get(KEY)).toBe('"thermal"');
    expect((await page()).readLabelFormat()).toBe("thermal");
  });

  it("PRO-06: a blocked storage keeps the choice until the page is left", async () => {
    blocked = true;
    const first = await page();
    first.writeLabelFormat("thermal");
    expect(first.readLabelFormat()).toBe("thermal");
    expect((await page()).readLabelFormat()).toBe("a6");
  });

  it("PRO-06: a choice made in another tab counts once this one comes back to a label button", async () => {
    const { readLabelFormat, writeLabelFormat } = await page();
    writeLabelFormat("thermal");
    store.set(KEY, '"a6"'); // the other tab, while no control listens here
    expect(readLabelFormat()).toBe("a6");
  });

  it("PRO-06: every control of the page hears of a choice", async () => {
    const { subscribeLabelFormat, writeLabelFormat } = await page();
    const heard = vi.fn();
    const stop = subscribeLabelFormat(heard);
    writeLabelFormat("thermal");
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
    writeLabelFormat("a6");
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
