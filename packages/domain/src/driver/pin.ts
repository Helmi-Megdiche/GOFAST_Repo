import { DRIVER_PIN_LENGTH, DRIVER_PIN_LOCK_MS, DRIVER_PIN_MAX_ATTEMPTS } from "./constants";

/**
 * The PIN rules of the driver app (LIV-01): format, wrong-attempt count, lock and unlock. Pure: the time is an argument
 * (`at`, epoch ms) and the PIN itself is never stored or compared here. The caller keeps the state per driver (RV-17).
 */
export type PinState = {
  /** Wrong PINs in a row since the last right one or the last unlock. */
  failedAttempts: number;
  /** Epoch ms at which the lock ends; null when the sign-in is not locked. */
  lockedUntil: number | null;
};

export const INITIAL_PIN_STATE: PinState = { failedAttempts: 0, lockedUntil: null };

const PIN_PATTERN = new RegExp(`^[0-9]{${DRIVER_PIN_LENGTH}}$`);

export function isPinFormat(pin: string): boolean {
  return PIN_PATTERN.test(pin);
}

/**
 * A lock that has ended is a clean state: the count starts again. A stored lock end further than one lock time away (a clock
 * that was set back, or a damaged value) is cut to `at` + the lock time, so a wrong clock can never lock for longer.
 */
function current(state: PinState, at: number): PinState {
  if (state.lockedUntil === null) return state;
  if (at >= state.lockedUntil) return INITIAL_PIN_STATE;
  const latest = at + DRIVER_PIN_LOCK_MS;
  return state.lockedUntil > latest ? { ...state, lockedUntil: latest } : state;
}

export function pinLock(
  state: PinState,
  at: number,
): { locked: false } | { locked: true; until: number } {
  const now = current(state, at);
  return now.lockedUntil === null ? { locked: false } : { locked: true, until: now.lockedUntil };
}

export function remainingPinAttempts(state: PinState, at: number): number {
  return Math.max(0, DRIVER_PIN_MAX_ATTEMPTS - current(state, at).failedAttempts);
}

/**
 * The state after one PIN check made at `at`. While locked nothing changes (an attempt is not counted and the lock is
 * not extended; a right PIN does not open it either: the caller checks `pinLock` first). A right PIN resets the count; the
 * last allowed wrong PIN starts the lock.
 */
export function afterPinAttempt(state: PinState, correct: boolean, at: number): PinState {
  const now = current(state, at);
  if (now.lockedUntil !== null) return now;
  if (correct) return INITIAL_PIN_STATE;
  const failedAttempts = now.failedAttempts + 1;
  return {
    failedAttempts,
    lockedUntil: failedAttempts >= DRIVER_PIN_MAX_ATTEMPTS ? at + DRIVER_PIN_LOCK_MS : null,
  };
}
