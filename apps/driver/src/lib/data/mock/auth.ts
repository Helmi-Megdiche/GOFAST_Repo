import {
  INITIAL_PIN_STATE,
  afterPinAttempt,
  isPinFormat,
  pinLock,
  remainingPinAttempts,
  type PinState,
} from "@fastgo/domain";
import { now } from "../../clock";
import { readItem, removeItem, writeItem } from "../../storage";
import { findDriver } from "../fixtures/drivers";
import type { DeviceStatus, DriverAuthPort, DriverSession, SignInResult } from "../ports";
import { DEVICES_KEY, PIN_STATE_KEY, readTable, writeTable } from "./tables";

export const DEVICE_ID_KEY = "fg.driver.deviceId";
export const SESSION_KEY = "fg.driver.session";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The id of this device, created on first launch and kept. A stored value that is not a UUID is replaced. */
export function getDeviceId(): string {
  const stored = readItem(DEVICE_ID_KEY);
  if (stored !== null && UUID.test(stored)) return stored;
  const id = crypto.randomUUID();
  writeItem(DEVICE_ID_KEY, id);
  return id;
}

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
 * Mock enrolment of a device for a driver. The real enrolment flow is not in the cahier (open question), so this is only
 * called by the dev-only screen and by tests. Returns false when storage refused the write.
 */
export function enrollDevice(deviceId: string, driverId: string): boolean {
  const devices = readTable(DEVICES_KEY, isString);
  devices.set(deviceId, driverId);
  return writeTable(DEVICES_KEY, devices);
}

export function createMockAuthPort(): DriverAuthPort {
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
    return { driverId: driver.id, firstName: driver.firstName, deviceId };
  }

  return {
    async deviceStatus(): Promise<DeviceStatus> {
      const driver = enrolledDriver(getDeviceId());
      if (driver === null) return { known: false };
      const state = readTable(PIN_STATE_KEY, isPinState).get(driver.id) ?? INITIAL_PIN_STATE;
      const lock = pinLock(state, now());
      return {
        known: true,
        driver: { id: driver.id, firstName: driver.firstName },
        lockedUntil: lock.locked ? lock.until : null,
      };
    },

    async signIn(pin: string): Promise<SignInResult> {
      const deviceId = getDeviceId();
      const driver = enrolledDriver(deviceId);
      if (driver === null) return { ok: false, reason: "unknownDevice" };

      const at = now();
      const states = readTable(PIN_STATE_KEY, isPinState);
      const before = states.get(driver.id) ?? INITIAL_PIN_STATE;
      const lock = pinLock(before, at);
      if (lock.locked) return { ok: false, reason: "locked", lockedUntil: lock.until };
      // A PIN of the wrong shape is not a try: the keypad cannot make one, so it is not counted.
      if (!isPinFormat(pin)) return { ok: false, reason: "badFormat" };

      const correct = pin === driver.pin;
      const after = afterPinAttempt(before, correct, at);
      states.set(driver.id, after);
      // Fail closed: if the count cannot be kept, nobody gets in and nothing is counted as a free try.
      if (!writeTable(PIN_STATE_KEY, states)) return { ok: false, reason: "unavailable" };

      if (correct) {
        if (
          !writeItem(
            SESSION_KEY,
            JSON.stringify({ driverId: driver.id, firstName: driver.firstName, deviceId }),
          )
        ) {
          return { ok: false, reason: "unavailable" };
        }
        return {
          ok: true,
          session: { driverId: driver.id, firstName: driver.firstName, deviceId },
        };
      }
      const afterLock = pinLock(after, at);
      if (afterLock.locked) return { ok: false, reason: "locked", lockedUntil: afterLock.until };
      return { ok: false, reason: "wrong", attemptsLeft: remainingPinAttempts(after, at) };
    },

    currentSession,

    signOut(): void {
      removeItem(SESSION_KEY);
    },
  };
}
