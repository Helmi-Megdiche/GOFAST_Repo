import { beforeEach, describe, expect, it } from "vitest";
import { LABEL_FORMAT_KEY, readLabelFormat, writeLabelFormat } from "./label-format";
import { useBrokenStorage, useMemoryStorage } from "./storage";

let store: Map<string, string>;
beforeEach(() => {
  store = useMemoryStorage();
});

describe("PRO-06: the label format remembered on this device", () => {
  it("PRO-06: nothing stored means A6", () => {
    expect(readLabelFormat()).toBe("a6");
  });

  it("PRO-06: a broken or unknown value means A6", () => {
    for (const raw of ["{", '"a4"', "150", "null", '{"format":"thermal"}', '"THERMAL"']) {
      store.set(LABEL_FORMAT_KEY, raw);
      expect(readLabelFormat(), raw).toBe("a6");
    }
  });

  it("PRO-06: the choice is read back, under fg.labelFormat.v1", () => {
    writeLabelFormat("thermal");
    expect(store.get("fg.labelFormat.v1")).toBe('"thermal"');
    expect(readLabelFormat()).toBe("thermal");
    writeLabelFormat("a6");
    expect(readLabelFormat()).toBe("a6");
  });

  it("PRO-06: a blocked storage gives A6 and does not throw", () => {
    useBrokenStorage();
    expect(() => writeLabelFormat("thermal")).not.toThrow();
    expect(readLabelFormat()).toBe("a6");
  });
});
