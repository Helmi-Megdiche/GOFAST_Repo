import { now as clockNow } from "../clock";
import { BATCH_MAX, BUFFER_MAX, KEEP_EVERY_MS, SEND_EVERY_MS } from "./constants";
import type { PositionSample } from "./source";
import type { PositionItem, PositionSendResult } from "../data/ports";

export type PositionSenderOptions = {
  send(items: PositionItem[]): Promise<PositionSendResult>;
  uuid?: () => string;
  now?: () => number;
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

/**
 * Keeps the points of a duty period in memory only (never storage, never a log: personal data) and sends them in batches.
 * Each point gets its `event_id` and its `occurred_at` (the sample's own time) once; a retry sends the same ones (R402).
 */
export function createPositionSender(options: PositionSenderOptions): PositionSender {
  const uuid = options.uuid ?? (() => crypto.randomUUID());
  const now = options.now ?? clockNow;
  let attemptedAt = 0;
  let buffer: PositionItem[] = [];
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastKeptAt: number | null = null;
  let first = true;
  let generation = 0;
  let inFlight = false;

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
    try {
      while (buffer.length > 0) {
        const batch = buffer.slice(0, BATCH_MAX);
        const result = await options.send(batch);
        // Stopped (or restarted) while the request was out: its answer is about an earlier period.
        if (mine !== generation) return;
        const sent = new Set(batch);
        if (result.kind === "ok" || result.kind === "conflict") {
          buffer = buffer.filter((item) => !sent.has(item));
        } else if (result.kind === "invalid") {
          const bad = new Set(result.indexes.map((n) => batch[n]).filter((i) => i !== undefined));
          buffer = buffer.filter((item) => !bad.has(item));
          return; // The rest goes with the next tick.
        } else if (result.kind === "ended") {
          stop();
          options.onEnded?.();
          return;
        } else {
          return; // unavailable: keep, retry next tick
        }
      }
    } catch {
      // A port that throws is a lost answer: keep the points.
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
      // A sample older than the last kept one means the phone clock moved back: a new start, keep it.
      const keep =
        lastKeptAt === null || sample.at < lastKeptAt || sample.at - lastKeptAt >= KEEP_EVERY_MS;
      if (keep) store(sample);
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

  function store(sample: PositionSample) {
    lastKeptAt = sample.at;
    buffer.push({
      eventId: uuid(),
      occurredAt: new Date(sample.at).toISOString(),
      lat: sample.lat,
      lng: sample.lng,
      accuracyM: sample.accuracyM,
    });
    if (buffer.length > BUFFER_MAX) buffer = buffer.slice(buffer.length - BUFFER_MAX);
  }
}
