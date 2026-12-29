import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  localStorage.clear();
});

const load = () => import("./map-app");

describe("DR3 LIV-04 the map app is asked once", () => {
  it("LIV-04 nothing is chosen at first, and a value that is not an app counts as nothing", async () => {
    const { readMapApp, MAP_APP_KEY } = await load();
    expect(readMapApp()).toBeNull();
    localStorage.setItem(MAP_APP_KEY, "apple");
    expect(readMapApp()).toBeNull();
  });

  it("LIV-04 the choice is kept on the phone", async () => {
    const { chooseMapApp, readMapApp, MAP_APP_KEY } = await load();
    chooseMapApp("waze");
    expect(readMapApp()).toBe("waze");
    expect(localStorage.getItem(MAP_APP_KEY)).toBe("waze");
  });

  it("LIV-04 a full storage: the new choice wins over the stored one until the app closes", async () => {
    const { chooseMapApp, readMapApp } = await load();
    chooseMapApp("google");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    chooseMapApp("waze");
    expect(readMapApp()).toBe("waze");
  });
});
