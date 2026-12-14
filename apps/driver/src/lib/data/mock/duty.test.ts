import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AMINE, SAMI } from "../fixtures/drivers";
import { createMockAuthPort, enrollDevice } from "./auth";
import { createMockDutyPort } from "./duty";

const DEVICE_A = "11111111-1111-4111-8111-111111111111";
const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);

const auth = createMockAuthPort();
const duty = createMockDutyPort(auth);

async function signInSami() {
  enrollDevice(DEVICE_A, SAMI.id);
  await auth.signIn(SAMI.pin);
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  localStorage.setItem("fg.driver.deviceId", DEVICE_A);
});
afterEach(() => vi.useRealTimers());

describe("duty port (LIV-02, mock only: no location)", () => {
  it("is off by default", async () => {
    await signInSami();
    expect(await duty.get(SAMI.id)).toEqual({ onDuty: false, since: null });
  });

  it("goes on duty with the time (ISO, UTC) and back off", async () => {
    await signInSami();
    expect(await duty.set(SAMI.id, true)).toEqual({
      onDuty: true,
      since: new Date(T0).toISOString(),
    });
    expect(await duty.get(SAMI.id)).toEqual({ onDuty: true, since: new Date(T0).toISOString() });
    expect(await duty.set(SAMI.id, false)).toEqual({ onDuty: false, since: null });
    expect(await duty.get(SAMI.id)).toEqual({ onDuty: false, since: null });
  });

  it("setting on duty again keeps the first start time", async () => {
    await signInSami();
    await duty.set(SAMI.id, true);
    vi.setSystemTime(T0 + 3_600_000);
    expect((await duty.set(SAMI.id, true)).since).toBe(new Date(T0).toISOString());
  });

  it("survives sign-out and a new sign-in of the same driver", async () => {
    await signInSami();
    await duty.set(SAMI.id, true);
    auth.signOut();
    await auth.signIn(SAMI.pin);
    expect((await duty.get(SAMI.id)).onDuty).toBe(true);
  });

  it("is kept per driver: one driver going on duty does not change another (RV-17)", async () => {
    await signInSami();
    await duty.set(SAMI.id, true);
    // a second device and driver
    const deviceB = "22222222-2222-4222-8222-222222222222";
    localStorage.setItem("fg.driver.deviceId", deviceB);
    enrollDevice(deviceB, AMINE.id);
    await auth.signIn(AMINE.pin);
    expect(await duty.get(AMINE.id)).toEqual({ onDuty: false, since: null });
    await duty.set(AMINE.id, true);
    await duty.set(AMINE.id, false);
    localStorage.setItem("fg.driver.deviceId", DEVICE_A);
    await auth.signIn(SAMI.pin);
    expect((await duty.get(SAMI.id)).onDuty).toBe(true);
  });

  it("refuses to read or change the duty of a driver who is not the signed-in one", async () => {
    await signInSami();
    await expect(duty.set(AMINE.id, true)).rejects.toThrow();
    await expect(duty.get(AMINE.id)).rejects.toThrow();
    expect(localStorage.getItem("fg.driver.mock.duty")).toBeNull();
  });

  it("refuses everything without a session", async () => {
    await expect(duty.get(SAMI.id)).rejects.toThrow();
    await expect(duty.set(SAMI.id, true)).rejects.toThrow();
  });

  it.each([
    ["not json"],
    ["null"],
    ["[]"],
    ['{"drv-sami":"on"}'],
    ['{"drv-sami":{"onDuty":"yes","since":1}}'],
  ])("reads a damaged duty table %j as off duty", async (raw) => {
    await signInSami();
    localStorage.setItem("fg.driver.mock.duty", raw);
    expect(await duty.get(SAMI.id)).toEqual({ onDuty: false, since: null });
  });

  it("fails with an error when storage refuses the write, and does not pretend it worked", async () => {
    await signInSami();
    const spy = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    try {
      await expect(duty.set(SAMI.id, true)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect((await duty.get(SAMI.id)).onDuty).toBe(false);
  });
});
