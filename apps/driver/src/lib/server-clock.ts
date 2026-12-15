import { now } from "./clock";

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

/** The clock of the API adapters: they feed it with the `Date` header of every answer (contract: every driver route sends it). */
export const serverClock: ServerClock = createServerClock();
