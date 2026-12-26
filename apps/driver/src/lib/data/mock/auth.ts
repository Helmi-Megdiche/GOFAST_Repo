import {
  INITIAL_PIN_STATE,
  afterPinAttempt,
  isPinFormat,
  pinLock,
  type PinState,
} from "@fastgo/domain";
import { now } from "../../clock";
import { readItem, removeItem, writeItem } from "../../storage";
import { DEVICE_ID_KEY, getDeviceId } from "../device-id";
import { findDriver } from "../fixtures/drivers";
import type {
  ChangePinResult,
  DeviceStatus,
  DriverAuthPort,
  DriverSession,
  SignInResult,
  SignOutResult,
} from "../ports";
import { isDriverPin, preparePin, registerMockPhone, sendMockCode } from "./registration";
import { DEVICES_KEY, PIN_STATE_KEY, readTable, writeTable } from "./tables";

export { DEVICE_ID_KEY, getDeviceId };
export const SESSION_KEY = "fg.driver.session";

const isString = (value: unknown): value is string => typeof value === "string";
const isPinState = (value: unknown): value is PinState => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    Number.isInteger(v.failedAttempts) &&
    (v.failedAttempts as number) >= 0 &&
    (v.lockedUntil === null || Number.isFinite(v.lockedUntil))
  );
};

/** The driver this device is enrolled for, only when that driver exists in the mock records. */
function enrolledDriver(deviceId: string) {
  const driverId = readTable(DEVICES_KEY, isString).get(deviceId);
  return driverId === undefined ? null : findDriver(driverId);
}

/**
 * Enrolment of a device with no SMS code and no PIN choice, for the dev-only screen and the tests; a driver's own way is the first
 * launch (`registration.ts`). Returns false when storage refused the write.
 */
export function enrollDevice(deviceId: string, driverId: string): boolean {
  const devices = readTable(DEVICES_KEY, isString);
  devices.set(deviceId, driverId);
  return writeTable(DEVICES_KEY, devices);
}

export function createMockAuthPort(): DriverAuthPort {
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());

  function currentSession(): DriverSession | null {
    const raw = readItem(SESSION_KEY);
    if (raw === null) return null;
    let stored: unknown;
    try {
      stored = JSON.parse(raw);
    } catch {
      return null;
    }
    if (typeof stored !== "object" || stored === null) return null;
    const { driverId, deviceId } = stored as Record<string, unknown>;
    if (!isString(driverId) || !isString(deviceId)) return null;
    // RV-19: the session is only a claim. It holds while this device is still enrolled for that driver.
    if (deviceId !== getDeviceId()) return null;
    const driver = enrolledDriver(deviceId);
    if (driver === null || driver.id !== driverId) return null;
    return {
      driverId: driver.id,
      firstName: driver.firstName,
      deviceId,
      managerPhone: driver.managerPhone,
    };
  }

  return {
    async deviceStatus(): Promise<DeviceStatus> {
      const driver = enrolledDriver(getDeviceId());
      if (driver === null) return { known: false };
      const state = readTable(PIN_STATE_KEY, isPinState).get(driver.id) ?? INITIAL_PIN_STATE;
      const lock = pinLock(state, now());
      return {
        known: true,
        driver: { firstName: driver.firstName },
        lockedUntil: lock.locked ? lock.until : null,
      };
    },

    sendRegistrationCode: sendMockCode,
    registerPhone: registerMockPhone,

    async signIn(pin: string): Promise<SignInResult> {
      const deviceId = getDeviceId();
      const driver = enrolledDriver(deviceId);
      if (driver === null) return { ok: false, reason: "unknownDevice" };

      // Compared before the count is read, so nothing is awaited between reading and writing it.
      const correct = await isDriverPin(driver, pin);
      const at = now();
      const states = readTable(PIN_STATE_KEY, isPinState);
      const before = states.get(driver.id) ?? INITIAL_PIN_STATE;
      const lock = pinLock(before, at);
      if (lock.locked) return { ok: false, reason: "locked", lockedUntil: lock.until };
      // A PIN of the wrong shape is not a try: the keypad cannot make one, so it is not counted.
      if (!isPinFormat(pin)) return { ok: false, reason: "badFormat" };

      const after = afterPinAttempt(before, correct, at);
      states.set(driver.id, after);
      // Fail closed: if the count cannot be kept, nobody gets in and nothing is counted as a free try.
      if (!writeTable(PIN_STATE_KEY, states)) return { ok: false, reason: "unavailable" };

      if (correct) {
        if (!writeItem(SESSION_KEY, JSON.stringify({ driverId: driver.id, deviceId }))) {
          return { ok: false, reason: "unavailable" };
        }
        notify();
        return {
          ok: true,
          session: {
            driverId: driver.id,
            firstName: driver.firstName,
            deviceId,
            managerPhone: driver.managerPhone,
          },
        };
      }
      const afterLock = pinLock(after, at);
      if (afterLock.locked) return { ok: false, reason: "locked", lockedUntil: afterLock.until };
      // The count stays on the server side of the mock (it still locks); the phone is told nothing about it.
      return { ok: false, reason: "wrong" };
    },

    async changePin({ current, next }): Promise<ChangePinResult> {
      const session = currentSession();
      const driver = session === null ? null : findDriver(session.driverId);
      if (driver === null) return { ok: false, reason: "signedOut" };
      if (!/^\d+$/.test(current) || !isPinFormat(next)) return { ok: false, reason: "badFormat" };
      if (current === next) return { ok: false, reason: "unchanged" };

      // As in `signIn`: nothing is awaited between reading and writing the count.
      const correct = await isDriverPin(driver, current);
      const keepPin = await preparePin(driver.id, next);
      const at = now();
      const states = readTable(PIN_STATE_KEY, isPinState);
      const before = states.get(driver.id) ?? INITIAL_PIN_STATE;
      const lock = pinLock(before, at);
      if (lock.locked) return { ok: false, reason: "locked", lockedUntil: lock.until };
      const after = afterPinAttempt(before, correct, at);
      states.set(driver.id, after);
      if (!writeTable(PIN_STATE_KEY, states)) return { ok: false, reason: "unavailable" };
      if (!correct) {
        const afterLock = pinLock(after, at);
        return afterLock.locked
          ? { ok: false, reason: "locked", lockedUntil: afterLock.until }
          : { ok: false, reason: "wrong" };
      }
      return keepPin() ? { ok: true } : { ok: false, reason: "unavailable" };
    },

    currentSession,

    async restore() {
      return currentSession();
    },

    async signOut(): Promise<SignOutResult> {
      removeItem(SESSION_KEY);
      notify();
      return { ok: true };
    },

    subscribe(listener) {
      // Another tab changes the stored session: the `storage` event is its signal.
      listeners.add(listener);
      window.addEventListener("storage", listener);
      return () => {
        listeners.delete(listener);
        window.removeEventListener("storage", listener);
      };
    },
  };
}
