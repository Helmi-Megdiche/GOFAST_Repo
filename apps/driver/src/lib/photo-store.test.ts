import { afterEach, describe, expect, it, vi } from "vitest";
import { createPhotoStore, STORE_TIMEOUT_MS } from "./photo-store";
import { memoryPhotoBackend } from "./photo-store.fake";

const jpeg = () => new Blob(["abc"], { type: "image/jpeg" });

afterEach(() => vi.unstubAllGlobals());

describe("LIV-10 photo store", () => {
  it("LIV-10 keeps the bytes as an ArrayBuffer with the driver and gives a Blob back", async () => {
    const { rows, backend } = memoryPhotoBackend();
    const store = createPhotoStore(backend);
    expect(await store.put("d1", "f1", jpeg())).toBe(true);
    expect(rows.get("f1")?.bytes).toBeInstanceOf(ArrayBuffer);
    expect(rows.get("f1")?.driverId).toBe("d1");
    const back = (await store.get("f1")) as Blob;
    expect(back.type).toBe("image/jpeg");
    expect(await back.text()).toBe("abc");
    await store.remove("f1");
    expect(await store.get("f1")).toBeNull();
  });

  it("LIV-10 nothing throws: a full store says false, a broken read is 'unreadable', not 'missing'", async () => {
    const broken = async () => {
      throw new DOMException("quota", "QuotaExceededError");
    };
    const store = createPhotoStore({ get: broken, put: broken, delete: broken, owners: broken });
    expect(await store.put("d1", "f1", jpeg())).toBe(false);
    expect(await store.get("f1")).toBe("unreadable");
    await expect(store.remove("f1")).resolves.toBeUndefined();
    await expect(store.sweep("d1", () => false)).resolves.toBeUndefined();
  });

  it("LIV-10 sweep removes the driver's unused files only, never another driver's", async () => {
    const { rows, backend } = memoryPhotoBackend();
    const store = createPhotoStore(backend);
    await store.put("d1", "used", jpeg());
    await store.put("d1", "orphan", jpeg());
    await store.put("d2", "other", jpeg());
    await store.sweep("d1", (id) => id === "used");
    expect([...rows.keys()].sort()).toEqual(["other", "used"]);
  });

  it("LIV-10 asks for persistent storage once, at the first put", async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal("navigator", { storage: { persist } });
    const store = createPhotoStore(memoryPhotoBackend().backend);
    await store.put("d1", "f1", jpeg());
    await store.put("d1", "f2", jpeg());
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("LIV-10 a store that does not answer counts as failed after 10 s", async () => {
    vi.useFakeTimers();
    try {
      const never = () => new Promise<never>(() => {});
      const store = createPhotoStore({ get: never, put: never, delete: never, owners: never });
      const out: unknown[] = [];
      void store.put("d1", "f1", jpeg()).then((v) => out.push(["put", v]));
      void store.get("f1").then((v) => out.push(["get", v]));
      await vi.advanceTimersByTimeAsync(STORE_TIMEOUT_MS - 1);
      expect(out).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(out).toEqual(
        expect.arrayContaining([
          ["put", false],
          ["get", "unreadable"],
        ]),
      );
      expect(STORE_TIMEOUT_MS).toBe(10_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
