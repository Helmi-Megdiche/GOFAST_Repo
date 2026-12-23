import { afterEach, describe, expect, it, vi } from "vitest";

const load = async () => {
  vi.resetModules();
  return import("./permissions-seen");
};

describe("LIV-02 permissions screen seen", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("LIV-02 writes fg.driver.permissionsSeen = 1 and reads it after a reload", async () => {
    const first = await load();
    expect(first.permissionsSeen()).toBe(false);
    first.markPermissionsSeen();
    expect(localStorage.getItem("fg.driver.permissionsSeen")).toBe("1");
    expect((await load()).permissionsSeen()).toBe(true);
  });

  it("LIV-02 blocked storage: memory still says seen, so no redirect loop", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const m = await load();
    m.markPermissionsSeen();
    expect(m.permissionsSeen()).toBe(true);
  });
});
