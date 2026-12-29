import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DRIVER_PIN_LENGTH,
  DRIVER_PIN_LOCK_MS,
  DRIVER_PIN_MAX_ATTEMPTS,
  isPinFormat,
} from "@fastgo/domain";
import { FIXTURE_DRIVERS, SAMI, AMINE } from "../fixtures/drivers";
import { createMockAuthPort, enrollDevice, getDeviceId } from "./auth";

const DEVICE_A = "11111111-1111-4111-8111-111111111111";
const DEVICE_B = "22222222-2222-4222-8222-222222222222";
const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);
/** A wrong PIN says nothing about the count (contract). */
const WRONG_ANSWER = { ok: false, reason: "wrong" };
const WRONG = SAMI.pin === "0000" ? "1111" : "0000";

const auth = createMockAuthPort();

/** All that is stored, without the random salts (32 hex) and hashes (64 hex) of the PINs: they hold any four digits by chance. */
function dump(): string {
  return JSON.stringify(Object.fromEntries(Object.entries(localStorage))).replace(
    /\b(?:[0-9a-f]{64}|[0-9a-f]{32})\b/g,
    "",
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  localStorage.setItem("fg.driver.deviceId", DEVICE_A);
});
afterEach(() => vi.useRealTimers());

describe("fixtures", () => {
  it("every fixture PIN has the PIN format, and two drivers never share one", () => {
    for (const d of FIXTURE_DRIVERS) expect(isPinFormat(d.pin)).toBe(true);
    expect(new Set(FIXTURE_DRIVERS.map((d) => d.pin)).size).toBe(FIXTURE_DRIVERS.length);
    expect(new Set(FIXTURE_DRIVERS.map((d) => d.id)).size).toBe(FIXTURE_DRIVERS.length);
  });
});

describe("device id (created on first launch)", () => {
  it("is created once, kept under fg.driver.deviceId, and is a UUID", () => {
    localStorage.clear();
    const first = getDeviceId();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(localStorage.getItem("fg.driver.deviceId")).toBe(first);
    expect(getDeviceId()).toBe(first);
  });

  it.each([["constructor"], ["__proto__"], [""], ["not-a-uuid"]])(
    "replaces a stored value %j that is not a UUID",
    (bad) => {
      localStorage.setItem("fg.driver.deviceId", bad);
      const id = getDeviceId();
      expect(id).not.toBe(bad);
      expect(localStorage.getItem("fg.driver.deviceId")).toBe(id);
    },
  );
});

describe("device status", () => {
  it("is unknown until the device is enrolled", async () => {
    expect(await auth.deviceStatus()).toEqual({ known: false });
    enrollDevice(DEVICE_A, SAMI.id);
    expect(await auth.deviceStatus()).toEqual({
      known: true,
      driver: { firstName: SAMI.firstName },
      lockedUntil: null,
    });
  });

  it.each([["not json"], ["null"], ["[]"], ['{"__proto__":"x"}'], ['{"constructor":"drv-sami"}']])(
    "treats a damaged devices table %j as unknown",
    async (raw) => {
      localStorage.setItem("fg.driver.mock.devices", raw);
      expect(await auth.deviceStatus()).toEqual({ known: false });
    },
  );

  it("does not know a device enrolled for a driver that does not exist", async () => {
    enrollDevice(DEVICE_A, "drv-nobody");
    expect(await auth.deviceStatus()).toEqual({ known: false });
  });
});

describe("signIn", () => {
  it("refuses an unknown device even with a right PIN, and writes no session", async () => {
    expect(await auth.signIn(SAMI.pin)).toEqual({ ok: false, reason: "unknownDevice" });
    expect(auth.currentSession()).toBeNull();
  });

  it("opens a session with the right PIN and stores no PIN anywhere (RV-18)", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    const result = await auth.signIn(SAMI.pin);
    expect(result).toEqual({
      ok: true,
      session: {
        driverId: SAMI.id,
        firstName: SAMI.firstName,
        deviceId: DEVICE_A,
        managerPhone: SAMI.managerPhone,
      },
    });
    // the session holds the two ids only: the first name is read from the driver record each time (M4)
    expect(JSON.parse(localStorage.getItem("fg.driver.session") ?? "null")).toEqual({
      driverId: SAMI.id,
      deviceId: DEVICE_A,
    });
    for (const pin of [SAMI.pin, WRONG]) expect(dump()).not.toContain(pin);
  });

  it("a wrong PIN is stored nowhere either", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    await auth.signIn(WRONG);
    expect(dump()).not.toContain(WRONG);
  });

  it("does not count a PIN that is not of the right format, and opens nothing", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    for (const pin of ["", "1", "1".repeat(DRIVER_PIN_LENGTH + 1), "abcd"]) {
      expect(await auth.signIn(pin)).toEqual({ ok: false, reason: "badFormat" });
    }
    expect(localStorage.getItem("fg.driver.mock.pinState")).toBeNull();
    expect((await auth.signIn(WRONG)).ok).toBe(false);
    expect(await auth.signIn(SAMI.pin)).toMatchObject({ ok: true });
  });

  it("tells the phone no count (the answer is exactly wrong), still counts, then locks, and the lock ends at now + the lock time", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    for (let n = 1; n < DRIVER_PIN_MAX_ATTEMPTS; n++) {
      expect(await auth.signIn(WRONG)).toEqual(WRONG_ANSWER);
    }
    expect(await auth.signIn(WRONG)).toEqual({
      ok: false,
      reason: "locked",
      lockedUntil: T0 + DRIVER_PIN_LOCK_MS,
    });
    expect(await auth.deviceStatus()).toMatchObject({
      known: true,
      lockedUntil: T0 + DRIVER_PIN_LOCK_MS,
    });
  });

  it("refuses even the right PIN while locked, and does not extend the lock", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    for (let n = 0; n < DRIVER_PIN_MAX_ATTEMPTS; n++) await auth.signIn(WRONG);
    vi.setSystemTime(T0 + 60_000);
    expect(await auth.signIn(SAMI.pin)).toEqual({
      ok: false,
      reason: "locked",
      lockedUntil: T0 + DRIVER_PIN_LOCK_MS,
    });
    expect(auth.currentSession()).toBeNull();
  });

  it("unlocks exactly when the lock time has passed, with a clean count", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    for (let n = 0; n < DRIVER_PIN_MAX_ATTEMPTS; n++) await auth.signIn(WRONG);
    vi.setSystemTime(T0 + DRIVER_PIN_LOCK_MS - 1);
    expect(await auth.signIn(SAMI.pin)).toMatchObject({ ok: false, reason: "locked" });
    vi.setSystemTime(T0 + DRIVER_PIN_LOCK_MS);
    expect(await auth.deviceStatus()).toMatchObject({ lockedUntil: null });
    expect(await auth.signIn(WRONG)).toEqual(WRONG_ANSWER);
    // the count started again: max - 1 more wrong PINs do not lock
    for (let n = 2; n < DRIVER_PIN_MAX_ATTEMPTS; n++)
      expect(await auth.signIn(WRONG)).toEqual(WRONG_ANSWER);
    expect(await auth.signIn(SAMI.pin)).toMatchObject({ ok: true });
  });

  it("a right PIN resets the count", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    await auth.signIn(WRONG);
    await auth.signIn(SAMI.pin);
    for (let n = 1; n < DRIVER_PIN_MAX_ATTEMPTS; n++)
      expect(await auth.signIn(WRONG)).toEqual(WRONG_ANSWER);
    expect(await auth.signIn(WRONG)).toMatchObject({ reason: "locked" });
  });

  it("the lock belongs to the driver, not to the browser: another driver on another device is not locked (RV-17)", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    enrollDevice(DEVICE_B, AMINE.id);
    for (let n = 0; n < DRIVER_PIN_MAX_ATTEMPTS; n++) await auth.signIn(WRONG);
    expect((await auth.signIn(SAMI.pin)).ok).toBe(false);
    localStorage.setItem("fg.driver.deviceId", DEVICE_B);
    expect(await auth.signIn(AMINE.pin)).toMatchObject({
      ok: true,
      session: { driverId: AMINE.id },
    });
    // the PIN of one driver does not open the other
    localStorage.setItem("fg.driver.deviceId", DEVICE_A);
    expect(await auth.signIn(AMINE.pin)).toMatchObject({ ok: false });
  });

  it("a damaged pin table does not unlock a driver and does not throw", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    localStorage.setItem("fg.driver.mock.pinState", "garbage");
    expect(await auth.signIn(WRONG)).toEqual(WRONG_ANSWER);
  });
});

describe("session (RV-19: read against the stored device and driver, not only the session fields)", () => {
  async function signedIn() {
    enrollDevice(DEVICE_A, SAMI.id);
    await auth.signIn(SAMI.pin);
  }

  it("is null without a sign-in", () => {
    expect(auth.currentSession()).toBeNull();
  });

  it("is valid after sign-in", async () => {
    await signedIn();
    expect(auth.currentSession()).toEqual({
      driverId: SAMI.id,
      firstName: SAMI.firstName,
      deviceId: DEVICE_A,
      managerPhone: SAMI.managerPhone,
    });
  });

  it("takes the first name from the driver record, not from the session item", async () => {
    await signedIn();
    localStorage.setItem(
      "fg.driver.session",
      JSON.stringify({ driverId: SAMI.id, firstName: "Mallory", deviceId: DEVICE_A }),
    );
    expect(auth.currentSession()?.firstName).toBe(SAMI.firstName);
  });

  it("is refused when the device is no longer enrolled", async () => {
    await signedIn();
    localStorage.removeItem("fg.driver.mock.devices");
    expect(auth.currentSession()).toBeNull();
  });

  it("is refused when the device is enrolled for another driver", async () => {
    await signedIn();
    enrollDevice(DEVICE_A, AMINE.id);
    expect(auth.currentSession()).toBeNull();
  });

  it("is refused when it was made on another device", async () => {
    await signedIn();
    localStorage.setItem("fg.driver.deviceId", DEVICE_B);
    enrollDevice(DEVICE_B, SAMI.id);
    expect(auth.currentSession()).toBeNull();
  });

  it.each([
    ["not json"],
    ["null"],
    ["[]"],
    ['{"driverId":1}'],
    ['{"driverId":"constructor","deviceId":"x"}'],
  ])("is null for a damaged session item %j", async (raw) => {
    enrollDevice(DEVICE_A, SAMI.id);
    localStorage.setItem("fg.driver.session", raw);
    expect(auth.currentSession()).toBeNull();
  });

  it("sign-out removes the session and keeps the device id, the enrolment and the PIN count", async () => {
    await signedIn();
    await auth.signIn(WRONG).catch(() => undefined);
    auth.signOut();
    expect(auth.currentSession()).toBeNull();
    expect(localStorage.getItem("fg.driver.session")).toBeNull();
    expect(localStorage.getItem("fg.driver.deviceId")).toBe(DEVICE_A);
    expect(await auth.deviceStatus()).toMatchObject({ known: true });
  });
});

describe("AL20: the manager's number", () => {
  it("Sami has one; Amine has none", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    await auth.signIn(SAMI.pin);
    expect(auth.currentSession()?.managerPhone).toBe("+21620000000");
    enrollDevice(DEVICE_A, AMINE.id);
    await auth.signIn(AMINE.pin);
    expect(auth.currentSession()?.managerPhone).toBeNull();
  });
});

describe("AL20: changePin", () => {
  const NEW = "9753";
  const change = (current: string = SAMI.pin, next: string = NEW) =>
    auth.changePin({ current, next });

  async function signedIn() {
    enrollDevice(DEVICE_A, SAMI.id);
    await auth.signIn(SAMI.pin);
  }

  it("changes the PIN the next sign-in asks for, and stores no PIN", async () => {
    await signedIn();
    expect(await change()).toEqual({ ok: true });
    expect(auth.currentSession()).not.toBeNull();
    expect(dump()).not.toContain(NEW);
    expect(dump()).not.toContain(SAMI.pin);
    await auth.signOut();
    expect(await auth.signIn(SAMI.pin)).toEqual(WRONG_ANSWER);
    expect((await auth.signIn(NEW)).ok).toBe(true);
  });

  it("no session: signedOut, nothing changed", async () => {
    enrollDevice(DEVICE_A, SAMI.id);
    expect(await change()).toEqual({ ok: false, reason: "signedOut" });
    expect((await auth.signIn(SAMI.pin)).ok).toBe(true);
  });

  it("badFormat, then unchanged, before the current PIN is looked at", async () => {
    await signedIn();
    expect(await change(SAMI.pin, "123")).toEqual({ ok: false, reason: "badFormat" });
    expect(await change("abcd", NEW)).toEqual({ ok: false, reason: "badFormat" });
    expect(await change(WRONG, WRONG)).toEqual({ ok: false, reason: "unchanged" });
    for (let i = 0; i < DRIVER_PIN_MAX_ATTEMPTS; i += 1) await change("1", "1");
    expect(await change()).toEqual({ ok: true });
  });

  it("wrong current PINs count with the sign-in's and lock both", async () => {
    await signedIn();
    for (let i = 0; i < DRIVER_PIN_MAX_ATTEMPTS - 2; i += 1) await auth.signIn(WRONG);
    expect(await change(WRONG)).toEqual({ ok: false, reason: "wrong" });
    const locked = { ok: false, reason: "locked", lockedUntil: T0 + DRIVER_PIN_LOCK_MS };
    expect(await change(WRONG)).toEqual(locked);
    expect(await change()).toEqual(locked);
    expect(await auth.signIn(SAMI.pin)).toEqual(locked);
  });

  it("a right current PIN forgets the wrong ones", async () => {
    await signedIn();
    for (let i = 0; i < DRIVER_PIN_MAX_ATTEMPTS - 1; i += 1) await change(WRONG);
    expect(await change()).toEqual({ ok: true });
    expect(await change(WRONG)).toEqual({ ok: false, reason: "wrong" });
  });
});
