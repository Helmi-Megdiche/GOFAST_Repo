import { describe, expect, it } from "vitest";
import { readView, VIEW_KEY, writeView } from "./dispatch-view";

const memory = (start: Record<string, string> = {}) => {
  const data = { ...start };
  return {
    data,
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
  };
};
const refused = () => {
  throw new Error("SecurityError");
};

describe("BO-06 A06 the stored layout", () => {
  it("is the present view until the columns are chosen", () => {
    const store = memory();
    expect(readView(() => store)).toBe("present");
    writeView(() => store, "columns");
    expect(readView(() => store)).toBe("columns");
    writeView(() => store, "present");
    expect(readView(() => store)).toBe("present");
  });
  it("is the present view for any other value", () => {
    expect(readView(() => memory({ [VIEW_KEY]: "grid" }))).toBe("present");
  });
  it("survives a storage that throws", () => {
    expect(readView(refused)).toBe("present");
    expect(() => writeView(refused, "columns")).not.toThrow();
  });
});
