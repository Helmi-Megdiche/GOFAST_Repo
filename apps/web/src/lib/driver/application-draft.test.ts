import { describe, expect, it } from "vitest";
import {
  DRAFT_KEY,
  readDraft,
  removeDraft,
  writeDraft,
  type ApplicationDraft,
} from "./application-draft";

function memory() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}
const NOW = new Date("2026-12-23T10:00:00Z");
const draft: ApplicationDraft = {
  token: "tok",
  expiresAt: "2026-12-24T09:00:00Z",
  stored: ["cin", "bankDetails"],
  fullName: "Amel Test",
  phone: "98 000 001",
  vehicle: "car",
  maybeSent: true,
};

describe("driver application draft (FE-05)", () => {
  it("writes one key and reads it back", () => {
    const store = memory();
    writeDraft(store, draft);
    expect([...store.map.keys()]).toEqual([DRAFT_KEY]);
    expect(readDraft(store, NOW)).toEqual({ ...draft, expired: false });
    removeDraft(store);
    expect(store.map.size).toBe(0);
  });

  it("never writes anything but its own fields", () => {
    const store = memory();
    writeDraft(store, { ...draft, fileName: "cin-amel.pdf" } as ApplicationDraft);
    expect(store.map.get(DRAFT_KEY)).not.toContain("cin-amel");
  });

  it("drops an unreadable draft", () => {
    for (const raw of [
      JSON.stringify({ ...draft, vehicle: "truck" }),
      JSON.stringify({ ...draft, stored: ["passport"] }),
      JSON.stringify({ ...draft, fullName: 3 }),
      "{",
      "null",
    ]) {
      const store = memory();
      store.setItem(DRAFT_KEY, raw);
      expect(readDraft(store, NOW), raw).toBeNull();
      expect(store.map.size, raw).toBe(0);
    }
  });

  it("keeps a draft with no token yet; papers then mean nothing", () => {
    const store = memory();
    writeDraft(store, { ...draft, token: null, expiresAt: null });
    expect(readDraft(store, NOW)).toMatchObject({ token: null, stored: [], fullName: "Amel Test" });
  });

  it.each(["2026-12-23T09:00:00Z", "soon"])("keeps only what was typed after %s", (expiresAt) => {
    const store = memory();
    writeDraft(store, { ...draft, expiresAt, maybeSent: true });
    expect(readDraft(store, NOW)).toMatchObject({
      token: null,
      stored: [],
      maybeSent: false,
      expired: true,
      fullName: "Amel Test",
    });
  });

  it("does nothing without a usable storage", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(() => writeDraft(broken, draft)).not.toThrow();
    expect(() => removeDraft(broken)).not.toThrow();
    expect(readDraft(broken, NOW)).toBeNull();
    expect(readDraft(null, NOW)).toBeNull();
  });
});
