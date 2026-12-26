import { now } from "./clock";
import { readItem, writeItem } from "./storage";

/**
 * The phone's clock can be wrong (set by hand, or never corrected). An offer expires at the server's `expires_at`, so the
 * countdown and the expiry view are read on the server's time: every port answer carries `serverNow`, the clock keeps the
 * offset of the last one (server minus phone) and `nowMs()` is the phone time plus that offset. Before the first answer
 * the offset is 0. An unreadable `serverNow` is ignored (the last good offset stays).
 */
export type ServerClock = {
  observe(serverNowIso: string): void;
  /** The server's time now, in epoch ms. */
  nowMs(): number;
  offsetMs(): number;
};

export function createServerClock(phoneNow: () => number = now): ServerClock {
  let offset = 0;
  return {
    observe(serverNowIso) {
      const at = Date.parse(serverNowIso);
      if (Number.isNaN(at)) return;
      offset = at - phoneNow();
    },
    nowMs: () => phoneNow() + offset,
    offsetMs: () => offset,
  };
}

/**
 * #582, R402: the clock that dates what the driver does. It keeps the server's time on the phone, so that a clock that is wrong, or is
 * put right without network, has no action refused. Kept in the storage: how far the phone is out, and a floor no press goes under.
 */
export type DriverClock = ServerClock & {
  /** The time of an action: after every earlier press of this phone, kept at once. */
  press(): string;
  /**
   * `unknown`: the server never answered on this phone. `yes`: it did since this page opened and the phone's clock has not moved apart
   * from the time that passed since. `no`: the server is to be asked first.
   */
  certain(): "unknown" | "yes" | "no";
};

export const CLOCK_KEY = "fg.driver.clock";
/** Under this the phone's clock and the count of time passed agree. */
const JITTER_MS = 2_000;
/** A clock that moved apart by more than this since the last answer is asked about again. */
const DOUBT_MS = 30_000;
/** An answer that says the clock is at most this far ahead changes nothing: an answer takes up to 10 s, and the time must not wobble. */
const AHEAD_MS = 12_000;
/**
 * The server takes a time up to 5 minutes ahead. A floor past this was set by a clock that ran ahead, and is brought to
 * `FLOOR_BACK_MS` ahead. A floor under it stays: a time the server may already hold must not be pressed under.
 */
const FLOOR_MAX_MS = 290_000;
const FLOOR_BACK_MS = 240_000;
/** A stored floor this far behind is written again. */
const FLOOR_LAG_MS = 60_000;

type Kept = { offset: number; floor: number };

function readKept(): Kept | null {
  try {
    const row = JSON.parse(readItem(CLOCK_KEY) ?? "null") as Partial<Kept> | null;
    return Number.isFinite(row?.offset) && Number.isFinite(row?.floor) ? (row as Kept) : null;
  } catch {
    return null;
  }
}

export type DriverClockOptions = {
  phoneNow?: () => number;
  /** Milliseconds that passed, whatever the phone's clock is set to. It may stand still while the phone sleeps. */
  elapsed?: () => number;
};

export function createDriverClock({
  phoneNow = now,
  elapsed = () => performance.now(),
}: DriverClockOptions = {}): DriverClock {
  /** This page's own, once loaded. */
  let offset: number | null = null;
  let floor = 0;
  /** The last write failed: memory may be ahead of the storage. */
  let unwritten = false;
  let last = { phone: phoneNow(), passed: elapsed() };
  let gap = 0;
  let answered = false;

  /** Another page may have pressed since: read each time. */
  const floorNow = (): number => {
    const stored = readKept()?.floor;
    if (stored === undefined) return floor;
    return unwritten ? Math.max(floor, stored) : stored;
  };
  const write = (next: number) => {
    floor = next;
    unwritten = !writeItem(CLOCK_KEY, JSON.stringify({ offset, floor }));
  };
  /** The server's time now, as this phone keeps it. */
  const look = (): number => {
    const reading = { phone: phoneNow(), passed: elapsed() };
    const apart = reading.phone - last.phone - (reading.passed - last.passed);
    last = reading;
    if (Math.abs(apart) > JITTER_MS) gap += Math.abs(apart);
    if (offset === null) {
      const kept = readKept();
      if (kept === null) return reading.phone;
      floor = kept.floor;
      // Set back while the app was closed: no time before the floor.
      offset = Math.max(kept.offset, kept.floor - reading.phone);
    } else if (apart < -JITTER_MS) {
      // Set back. Set forward looks like a sleep, so nothing is taken off then: the next answer says.
      offset -= apart;
    }
    return reading.phone + offset;
  };

  /** The server's time is known well: it answered this page, and the phone's clock has not moved apart since. */
  const sure = () => answered && gap <= DOUBT_MS;
  /** A floor further ahead than the server takes, seen from `from`, was set by a clock that ran ahead. */
  const capped = (held: number, from: number) =>
    held > from + FLOOR_MAX_MS ? from + FLOOR_BACK_MS : held;

  return {
    observe(serverTime) {
      const at = Date.parse(serverTime);
      if (Number.isNaN(at)) return;
      let time = look();
      const before = offset;
      // The header is cut to the second, and now is never before what the server had recorded when it answered.
      if (offset === null || time < at + 1_000 || time > at + AHEAD_MS) {
        offset = at + 1_000 - last.phone;
        time = at + 1_000;
      }
      gap = 0;
      answered = true;
      const stored = readKept()?.floor;
      const held = floorNow();
      const next = Math.max(capped(held, at), time);
      // Every write wakes the other tab, which reads the server, which would write again: a floor a little behind waits.
      const behind = stored === undefined || next < stored || next - stored > FLOOR_LAG_MS;
      if (offset !== before || behind) write(next);
      else floor = next;
    },
    nowMs: look,
    offsetMs: () => {
      look();
      return offset ?? 0;
    },
    press() {
      const time = look();
      if (offset === null) return new Date(time).toISOString();
      // Another tab whose clock is out may have pushed the floor far ahead since the last answer.
      const held = sure() ? capped(floorNow(), Math.floor(time)) : floorNow();
      const pressed = Math.max(Math.ceil(time), held + 1);
      write(pressed);
      return new Date(pressed).toISOString();
    },
    certain() {
      look();
      if (offset === null) return "unknown";
      return sure() ? "yes" : "no";
    },
  };
}

/** The clock of the app: the API adapters feed it with the `Date` header of every answer (contract: every driver route sends it). */
export const serverClock: DriverClock = createDriverClock();
