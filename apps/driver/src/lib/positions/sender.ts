import { now as clockNow } from "../clock";
import { serverClock, type DriverClock } from "../server-clock";
import { BATCH_MAX, BUFFER_MAX, KEEP_EVERY_MS, SEND_EVERY_MS } from "./constants";
import type { PositionSample } from "./source";
import type { PositionItem, PositionSendResult } from "../data/ports";

export type PositionSenderOptions = {
  send(items: PositionItem[]): Promise<PositionSendResult>;
  uuid?: () => string;
  /** The phone's clock, the one of `PositionSample.at`. */
  now?: () => number;
  /** Milliseconds that passed, whatever the phone's clock is set to. It may stand still while the phone sleeps. */
  elapsed?: () => number;
  /** The server's time on this phone. */
  clock?: Pick<DriverClock, "nowMs" | "offsetMs" | "certain">;
  /** Called once when the server ends the session (401, 403): the sender has stopped and emptied itself. */
  onEnded?: () => void;
};

export interface PositionSender {
  /** Starts a duty period: arms the 60 s timer. */
  start(): void;
  add(sample: PositionSample): void;
  /** Off duty or sign-out: stops the timer and drops everything not sent. Nothing is kept after duty. */
  stop(): void;
  flush(): Promise<void>;
  /** Test and tracker read: points waiting. */
  size(): number;
}

type Point = {
  item: PositionItem;
  /** The count of time passed when the phone read the position. */
  passed: number;
  /** What the phone's clock was believed to be out by when the point was dated. */
  offset: number;
  /** Dated while the server's time was in doubt: dated again before it leaves. */
  unsure: boolean;
  /** Sent, and the answer lost: the server may hold it, so its time stays. */
  left: boolean;
};

/**
 * Keeps the points of a duty period in memory only (never storage, never a log: personal data) and sends them in batches.
 * Each point gets its `event_id` once and its `occurred_at` in the server's time, never the phone's: the server refuses a whole batch
 * over 5 minutes ahead and counts an old point as no position, so a wrong phone clock made the driver look lost (R302, R305, R407).
 * A point that may have reached the server keeps its time: a retry sends the same id and time (R402).
 */
export function createPositionSender(options: PositionSenderOptions): PositionSender {
  const uuid = options.uuid ?? (() => crypto.randomUUID());
  const now = options.now ?? clockNow;
  const elapsed = options.elapsed ?? (() => performance.now());
  const clock = options.clock ?? serverClock;
  let attemptedAt = 0;
  let buffer: Point[] = [];
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastKeptAt: number | null = null;
  let first = true;
  let generation = 0;
  let inFlight = false;
  let unheard = 0;

  const stop = () => {
    generation += 1;
    if (timer !== null) clearInterval(timer);
    timer = null;
    buffer = [];
    lastKeptAt = null;
    first = true;
  };

  async function flush(): Promise<void> {
    if (inFlight) return;
    inFlight = true;
    attemptedAt = now();
    const mine = generation;
    let batch: Point[] = [];
    let probed = false;
    let refused = false;
    try {
      while (buffer.length > 0) {
        dateAgain();
        // In doubt, one point goes first: its answer gives the server's time, and the others are dated with it.
        const probe: boolean =
          !probed &&
          buffer.length > MINUTE &&
          clock.certain() !== "yes" &&
          buffer.some((p) => p.unsure);
        probed ||= probe;
        batch = buffer.slice(0, probe ? 1 : BATCH_MAX);
        const result = await options.send(batch.map((p) => p.item));
        // Stopped (or restarted) while the request was out: its answer is about an earlier period.
        if (mine !== generation) return;
        const sent = new Set(batch);
        if (result.kind === "ok" || result.kind === "conflict") {
          buffer = buffer.filter((p) => !sent.has(p));
          if (clock.certain() !== "no") unheard = 0;
          else if (probe && ++unheard < PROBES_MAX) return;
        } else if (result.kind === "invalid" && result.ahead && !refused) {
          // Nothing of the batch was written, and a time refused now was refused before: these ids are free.
          const from = Math.min(...result.indexes.map((n) => timeOf(batch[n]!)));
          for (const p of batch) {
            if (timeOf(p) < from) continue;
            p.unsure = true;
            p.left = false;
          }
          refused = true; // The answer gave the server's time: dated again and sent at once, else with the next tick.
          if (clock.certain() !== "yes") return;
        } else if (result.kind === "invalid") {
          // Also a point refused again once dated in the server's time: it must not hold the others.
          const bad = new Set(result.indexes.map((n) => batch[n]).filter((p) => p !== undefined));
          buffer = buffer.filter((p) => !bad.has(p));
          return; // The rest goes with the next tick.
        } else if (result.kind === "ended") {
          stop();
          options.onEnded?.();
          return;
        } else {
          for (const p of batch) p.left = true;
          return; // unavailable: keep, retry next tick
        }
      }
    } catch {
      // A port that throws is a lost answer: keep the points.
      for (const p of batch) p.left = true;
    } finally {
      inFlight = false;
    }
  }

  return {
    start() {
      if (timer !== null) return;
      attemptedAt = now();
      timer = setInterval(() => void flush(), SEND_EVERY_MS);
    },
    add(sample) {
      if (timer === null) return;
      // The age of the fix is read on one clock, the phone's. Never dated after now.
      const age = Math.max(0, now() - sample.at);
      const at = clock.nowMs() - age;
      // A time before the last kept one means the clock moved back: a new start, keep it.
      const keep = lastKeptAt === null || at < lastKeptAt || at - lastKeptAt >= KEEP_EVERY_MS;
      if (keep) store(sample, at, age);
      // A page in the background may not run its timers: a fix that arrives sends what has waited long enough.
      // A phone clock set back counts as long enough, or nothing would leave until it caught up.
      if (first ? keep : buffer.length > 0 && Math.abs(now() - attemptedAt) >= SEND_EVERY_MS) {
        first = false;
        void flush();
      }
    },
    stop,
    flush,
    size: () => buffer.length,
  };

  function store(sample: PositionSample, at: number, age: number) {
    lastKeptAt = at;
    buffer.push({
      item: {
        eventId: uuid(),
        occurredAt: new Date(at).toISOString(),
        lat: sample.lat,
        lng: sample.lng,
        accuracyM: sample.accuracyM,
      },
      passed: elapsed() - age,
      offset: clock.offsetMs(),
      unsure: clock.certain() !== "yes",
      left: false,
    });
    if (buffer.length > BUFFER_MAX) buffer = buffer.slice(buffer.length - BUFFER_MAX);
  }

  /**
   * Once the server's time is known well, dates again the points dated in doubt. The clock takes a phone clock set forward for a sleep,
   * so the points after it are too late by as much and those before it are not: from the newest point to the oldest, `late` is what the
   * dates are out by, and it changes where the dates moved apart from the time that passed. Before that nothing changes.
   */
  function dateAgain() {
    if (clock.certain() !== "yes" || !buffer.some((p) => p.unsure && !p.left)) return;
    let late = buffer.at(-1)!.offset - clock.offsetMs();
    let next = { at: clock.nowMs() + late, passed: elapsed() };
    for (const p of [...buffer].reverse()) {
      const at = timeOf(p);
      const apart = next.at - at - (next.passed - p.passed);
      next = { at, passed: p.passed };
      // Set back; or set forward, by what is left to explain at most: the rest of the gap was a sleep, and those dates are right.
      if (apart < -JUMP_MS) late -= apart;
      else if (apart > JUMP_MS && late > 0) late -= Math.min(apart, late);
      if (!p.unsure) late = 0;
      if (!p.unsure || p.left) continue;
      p.item = { ...p.item, occurredAt: new Date(at - late).toISOString() };
      p.unsure = false;
    }
  }
}

/** The dates and the time that passed moved apart by more than a phone dozing between two fixes. */
const JUMP_MS = 30_000;
/** The points of one minute leave together even in doubt: a phone that dozes, its clock right, still sends one request. */
const MINUTE = SEND_EVERY_MS / KEEP_EVERY_MS;
/** After as many sends in doubt whose answer was too slow to set the clock, the points leave as they are. */
const PROBES_MAX = 3;
const timeOf = (point: Point) => Date.parse(point.item.occurredAt);
