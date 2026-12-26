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
  /**
   * Called when a request leaves; what it returns is `observe` for its answer. An answer read long after it was asked for (the phone
   * slept meanwhile) carries an old time, so it says nothing.
   */
  asking(): (serverTime: string) => void;
  /** The sender sends an event of this time. */
  leaves(time: string): void;
  /** Resolves at the next answer that sets the clock. */
  heard(): Promise<void>;
};

export const CLOCK_KEY = "fg.driver.clock";
/** Under this the phone's clock and the count of time passed agree. */
const JITTER_MS = 2_000;
/** A clock that moved apart by more than this since the last answer is asked about again. */
const DOUBT_MS = 30_000;
/** An answer that says the clock is at most this far ahead changes nothing: an answer takes up to 10 s, and the time must not wobble. */
const AHEAD_MS = 12_000;
/** An answer that took longer than this says nothing about now: it would set a right clock back. */
const ANSWER_MS = AHEAD_MS;
/** A clock set back by what it had been set forward, give or take this, is where it was before. */
const UNDONE_MS = 5_000;
/**
 * The server takes a time up to 5 minutes ahead; this leaves room for what the phone's idea of the server's time is out. A floor past
 * this was set by a clock that ran ahead, and is brought down to it. A floor under it stays: the server may already hold that time.
 * The sender dates again what is past it (`dateAhead`): one limit for both, or the order of the presses would be lost.
 */
export const AHEAD_MAX_MS = 280_000;
/** A stored floor this far behind is written again. */
const FLOOR_LAG_MS = 60_000;

/** `sent`: the latest time that was sent. The server may hold it, so the floor never goes under it. */
type Kept = { offset: number; floor: number; sent: number };

function readKept(): Kept | null {
  try {
    const row = JSON.parse(readItem(CLOCK_KEY) ?? "null") as Partial<Kept> | null;
    if (!Number.isFinite(row?.offset) || !Number.isFinite(row?.floor)) return null;
    return { ...(row as Kept), sent: Number.isFinite(row?.sent) ? (row as Kept).sent : 0 };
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
  let sent = 0;
  /** The last write failed: memory may be ahead of the storage. */
  let unwritten = false;
  let last = { phone: phoneNow(), passed: elapsed() };
  let gap = 0;
  let answered = false;
  /** The jumps forward since the last answer: a sleep, or a clock set forward. */
  let forward: number[] = [];
  let listeners: (() => void)[] = [];

  /** Another page may have pressed since: read each time. */
  const floorNow = (): number => {
    const stored = readKept()?.floor;
    if (stored === undefined) return floor;
    return unwritten ? Math.max(floor, stored) : stored;
  };
  const lastSent = () => (sent = Math.max(sent, readKept()?.sent ?? 0));
  const write = (next: number) => {
    floor = next;
    unwritten = !writeItem(CLOCK_KEY, JSON.stringify({ offset, floor, sent: lastSent() }));
  };
  /** The server's time now, as this phone keeps it. */
  const look = (): number => {
    const reading = { phone: phoneNow(), passed: elapsed() };
    const apart = reading.phone - last.phone - (reading.passed - last.passed);
    last = reading;
    if (Math.abs(apart) > JITTER_MS) gap += Math.abs(apart);
    if (apart > JITTER_MS) forward.push(apart);
    if (offset === null) {
      const kept = readKept();
      if (kept === null) return reading.phone;
      floor = kept.floor;
      // Set back while the app was closed: no time before the floor.
      offset = Math.max(kept.offset, kept.floor - reading.phone);
    } else if (apart < -JITTER_MS) {
      // Set forward looks like a sleep, so nothing is taken off then: the next answer says. Set back by as much, it was no sleep, and
      // the clock is right again. Any other set back is made up for.
      const undone = forward.findIndex((jump) => Math.abs(jump + apart) <= UNDONE_MS);
      if (undone === -1) offset -= apart;
      else forward.splice(undone, 1);
    }
    return reading.phone + offset;
  };

  /** The server's time is known well: it answered this page, and the phone's clock has not moved apart since. */
  const sure = () => answered && gap <= DOUBT_MS;
  /** A floor further ahead than the server takes, seen from `from`, was set by a clock that ran ahead. */
  const capped = (held: number, from: number) =>
    Math.min(held, Math.max(from + AHEAD_MAX_MS, lastSent()));

  const observe = (serverTime: string) => {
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
    forward = [];
    answered = true;
    const stored = readKept()?.floor;
    const held = floorNow();
    const next = Math.max(capped(held, at), time);
    // Every write wakes the other tab, which reads the server, which would write again: a floor a little behind waits.
    const behind = stored === undefined || next < stored || next - stored > FLOOR_LAG_MS;
    if (offset !== before || behind) write(next);
    else floor = next;
    const told = listeners;
    listeners = [];
    for (const tell of told) tell();
  };

  return {
    observe,
    asking() {
      const from = { phone: phoneNow(), passed: elapsed() };
      return (serverTime) => {
        const took = phoneNow() - from.phone;
        const counted = elapsed() - from.passed;
        if (Math.abs(took - counted) <= JITTER_MS && counted <= ANSWER_MS) observe(serverTime);
      };
    },
    heard: () => new Promise((resolve) => listeners.push(resolve)),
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
    leaves(time) {
      const at = Date.parse(time);
      if (offset === null || at <= lastSent()) return;
      sent = at;
      write(Math.max(floorNow(), at));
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
