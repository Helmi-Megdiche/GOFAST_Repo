import { beforeEach, describe, expect, it } from "vitest";
import { DEVICE_ID_KEY, getDeviceId, setDeviceId } from "./device-id";

const PASTED = "33333333-3333-4333-8333-333333333333";

beforeEach(() => localStorage.clear());

describe("device id (shared by the mock and the API adapter)", () => {
  it("is created on first launch and kept", () => {
    const first = getDeviceId();
    expect(getDeviceId()).toBe(first);
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBe(first);
  });

  it("setDeviceId stores a pasted UUID (trimmed, lower case) and getDeviceId returns it", () => {
    expect(setDeviceId(`  ${PASTED.toUpperCase()} \n`)).toBe(true);
    expect(getDeviceId()).toBe(PASTED);
  });

  it("setDeviceId refuses anything that is not a UUID and writes nothing", () => {
    for (const bad of ["", "abc", `${PASTED}x`, "not-a-uuid-at-all"]) {
      expect(setDeviceId(bad)).toBe(false);
    }
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBeNull();
  });
});
