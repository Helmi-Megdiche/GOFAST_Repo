import { describe, expect, it } from "vitest";
import { DRIVER_PIN_LENGTH, DRIVER_PIN_LOCK_MS, DRIVER_PIN_MAX_ATTEMPTS } from "./constants";
import {
  INITIAL_PIN_STATE,
  afterPinAttempt,
  isPinFormat,
  pinLock,
  remainingPinAttempts,
  type PinState,
} from "./pin";

// A fixed instant; the rules take the time as an argument (RV-08: nothing here reads the clock).
const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);

/** The state after `n` wrong PINs in a row, each one second after the other. */
function afterWrong(n: number, start: PinState = INITIAL_PIN_STATE): PinState {
  let state = start;
  for (let i = 0; i < n; i++) state = afterPinAttempt(state, false, T0 + i * 1000);
  return state;
}

describe("driver PIN constants (unsourced, ask GOFAST)", () => {
  it("are positive integers", () => {
    for (const value of [DRIVER_PIN_LENGTH, DRIVER_PIN_MAX_ATTEMPTS, DRIVER_PIN_LOCK_MS]) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
    }
  });
});

describe("isPinFormat", () => {
  it("accepts exactly the PIN length of ASCII digits", () => {
    expect(isPinFormat("0".repeat(DRIVER_PIN_LENGTH))).toBe(true);
    expect(isPinFormat("1234".slice(0, DRIVER_PIN_LENGTH).padEnd(DRIVER_PIN_LENGTH, "5"))).toBe(
      true,
    );
  });

  it.each([
    ["too short", "1".repeat(DRIVER_PIN_LENGTH - 1)],
    ["too long", "1".repeat(DRIVER_PIN_LENGTH + 1)],
    ["empty", ""],
    ["letters", "a".repeat(DRIVER_PIN_LENGTH)],
    ["spaces", " ".repeat(DRIVER_PIN_LENGTH)],
    ["a sign", "-" + "1".repeat(DRIVER_PIN_LENGTH - 1)],
    ["Arabic-Indic digits", "٠".repeat(DRIVER_PIN_LENGTH)],
    ["a trailing newline", "1".repeat(DRIVER_PIN_LENGTH) + "\n"],
  ])("refuses %s", (_name, pin) => {
    expect(isPinFormat(pin)).toBe(false);
  });
});

describe("wrong PIN counting", () => {
  it("starts with every attempt left and no lock", () => {
    expect(remainingPinAttempts(INITIAL_PIN_STATE, T0)).toBe(DRIVER_PIN_MAX_ATTEMPTS);
    expect(pinLock(INITIAL_PIN_STATE, T0)).toEqual({ locked: false });
  });

  it("counts one attempt per wrong PIN and does not lock before the last one", () => {
    for (let n = 1; n < DRIVER_PIN_MAX_ATTEMPTS; n++) {
      const state = afterWrong(n);
      expect(remainingPinAttempts(state, T0 + 10_000)).toBe(DRIVER_PIN_MAX_ATTEMPTS - n);
      expect(pinLock(state, T0 + 10_000).locked).toBe(false);
    }
  });

  it("locks on the last allowed wrong PIN, for the lock duration counted from that attempt", () => {
    const state = afterWrong(DRIVER_PIN_MAX_ATTEMPTS);
    const lastAt = T0 + (DRIVER_PIN_MAX_ATTEMPTS - 1) * 1000;
    expect(pinLock(state, lastAt)).toEqual({ locked: true, until: lastAt + DRIVER_PIN_LOCK_MS });
    expect(remainingPinAttempts(state, lastAt)).toBe(0);
  });

  it("a right PIN resets the counter", () => {
    const state = afterPinAttempt(afterWrong(DRIVER_PIN_MAX_ATTEMPTS - 1), true, T0 + 60_000);
    expect(state).toEqual(INITIAL_PIN_STATE);
    expect(remainingPinAttempts(state, T0 + 60_000)).toBe(DRIVER_PIN_MAX_ATTEMPTS);
  });

  it("an attempt made while locked is not counted and does not extend the lock", () => {
    const locked = afterWrong(DRIVER_PIN_MAX_ATTEMPTS);
    const lockedAt = T0 + (DRIVER_PIN_MAX_ATTEMPTS - 1) * 1000;
    const during = lockedAt + 60_000;
    expect(afterPinAttempt(locked, false, during)).toEqual(locked);
    // not even a right PIN opens the lock: the caller checks pinLock first, and this keeps the state as it was
    expect(afterPinAttempt(locked, true, during)).toEqual(locked);
  });
});

describe("unlock after the lock time", () => {
  const locked = afterWrong(DRIVER_PIN_MAX_ATTEMPTS);
  const until = T0 + (DRIVER_PIN_MAX_ATTEMPTS - 1) * 1000 + DRIVER_PIN_LOCK_MS;

  it("is still locked one millisecond before the end", () => {
    expect(pinLock(locked, until - 1)).toEqual({ locked: true, until });
  });

  it("is unlocked at the exact end, with every attempt back", () => {
    expect(pinLock(locked, until)).toEqual({ locked: false });
    expect(remainingPinAttempts(locked, until)).toBe(DRIVER_PIN_MAX_ATTEMPTS);
  });

  it("starts a new count after the lock: one wrong PIN leaves max - 1 attempts, not zero", () => {
    const next = afterPinAttempt(locked, false, until + 5_000);
    expect(remainingPinAttempts(next, until + 5_000)).toBe(DRIVER_PIN_MAX_ATTEMPTS - 1);
    expect(pinLock(next, until + 5_000).locked).toBe(false);
  });

  it("a right PIN after the lock gives a clean state", () => {
    expect(afterPinAttempt(locked, true, until)).toEqual(INITIAL_PIN_STATE);
  });
});

describe("a lock end that is too far away (clock set back, damaged value)", () => {
  const far: PinState = {
    failedAttempts: DRIVER_PIN_MAX_ATTEMPTS,
    lockedUntil: T0 + 40 * 24 * 3_600_000,
  };

  it("is cut to one lock time from now", () => {
    expect(pinLock(far, T0)).toEqual({ locked: true, until: T0 + DRIVER_PIN_LOCK_MS });
  });

  it("does not change a lock end that is already within one lock time", () => {
    const near: PinState = { failedAttempts: DRIVER_PIN_MAX_ATTEMPTS, lockedUntil: T0 + 1000 };
    expect(pinLock(near, T0)).toEqual({ locked: true, until: T0 + 1000 });
  });
});
