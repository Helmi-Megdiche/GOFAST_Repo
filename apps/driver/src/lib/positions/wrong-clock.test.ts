import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PositionItem, PositionSendResult } from "../data/ports";
import { CLOCK_KEY, createDriverClock, type DriverClock } from "../server-clock";
import { createPositionSender } from "./sender";

const MIN = 60_000;
const DUTY = Date.UTC(2026, 11, 16, 10, 0, 0);

/** The phone, and a server with the rules of `POST /v1/positions` (`apps/api`: `recordPositions`, `core.record_positions`). */
function world(phoneOut: number) {
  let real = DUTY;
  let out = phoneOut;
  /** Stands still while the phone sleeps. */
  let passed = 5_000;
  let slow = false;
  let network: "up" | "down" | "answerLost" = "up";
  let id = 0;
  const stored = new Map<string, { at: number; taken: number }>();
  const requests: { status: number; ids: string[] }[] = [];
  const first = new Set<string>();
  const ignored = new Set<string>();
  let lastPosition: number | null = null;
  const phoneNow = () => real + out;
  const elapsed = () => passed;
  /** `lat` says when the point was really taken. */
  const takenAt = (item: PositionItem) => DUTY + item.lat * MIN;

  function answer(items: PositionItem[]): PositionSendResult {
    const ids = items.map((i) => i.eventId);
    const say = (status: number, result: PositionSendResult) => {
      requests.push({ status, ids });
      return result;
    };
    const at = items.map((i) => Date.parse(i.occurredAt));
    const n = at.findIndex((t) => t > real + 5 * MIN);
    if (n !== -1) return say(400, { kind: "invalid", indexes: [n], ahead: true });
    if (items.some((i, k) => stored.has(i.eventId) && stored.get(i.eventId)!.at !== at[k]))
      return say(409, { kind: "conflict" });
    items.forEach((item, k) => {
      if (stored.has(item.eventId)) return;
      if (at[k]! < DUTY) return void ignored.add(item.eventId);
      stored.set(item.eventId, { at: at[k]!, taken: takenAt(item) });
      lastPosition = Math.max(lastPosition ?? -Infinity, Math.min(at[k]!, real));
    });
    return say(200, { kind: "ok", recorded: items.length, ignored: 0 });
  }

  let clock: DriverClock;
  let sender: ReturnType<typeof createPositionSender>;
  const open = () => {
    clock = createDriverClock({ phoneNow, elapsed });
    sender = createPositionSender({
      now: phoneNow,
      elapsed,
      clock,
      uuid: () => `e${++id}`,
      send: async (items) => {
        const heard = clock.asking();
        if (clock.certain() !== "yes")
          for (const i of items.length > 2 ? [] : items) first.add(i.eventId);
        if (network === "down") return { kind: "unavailable" };
        const result = answer(items);
        if (network === "answerLost") return { kind: "unavailable" };
        if (slow) {
          real += 13_000;
          passed += 13_000;
        }
        heard(new Date(Math.floor(real / 1000) * 1000).toUTCString());
        return result;
      },
    });
    sender.start();
  };

  const settle = async () => {
    for (let i = 0; i < 60; i += 1) await Promise.resolve();
  };
  return {
    open,
    /** Any other answer of the server (the mission list, the duty switch). */
    hear: () => clock.asking()(new Date(real).toUTCString()),
    async fix() {
      sender.add({ lat: (real - DUTY) / MIN, lng: 10.18, accuracyM: 9, at: phoneNow() - 1_000 });
      await settle();
    },
    async flush() {
      await sender.flush();
    },
    /** Time passes, a fix every 15 s. `counted`: what the count of time passed sees of it (screen locked: less). */
    async drive(minutes: number, counted = 15_000) {
      for (let i = 0; i < minutes * 4; i += 1) {
        real += 15_000;
        passed += counted;
        await this.fix();
      }
    },
    sleep(minutes: number) {
      real += minutes * MIN;
    },
    slow: (state: boolean) => (slow = state),
    setPhone: (ms: number) => (out = ms),
    network: (state: typeof network) => (network = state),
    waiting: () => sender.size(),
    points: () => [...stored.values()],
    requests,
    ignored: () => ignored.size,
    made: () => id,
    /** The points that left while the server's time was in doubt: two per request at most. */
    first: () => first.size,
    /** R302, R305: dispatch sees no position under 300 s old. */
    lost: () => lastPosition === null || real - lastPosition > 300_000,
    /** The furthest any stored point is from when it was taken. */
    worst: () => Math.max(0, ...[...stored.values()].map((p) => Math.abs(p.at - p.taken))),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.removeItem(CLOCK_KEY);
});
afterEach(() => vi.useRealTimers());

describe("T13 R302 R305 R407 LIV-02 positions of a phone with a wrong clock", () => {
  it.each([
    ["10 minutes ahead", 10 * MIN],
    ["10 minutes behind", -10 * MIN],
    ["a day ahead", 24 * 60 * MIN],
  ])(
    "T13 R305 a phone %s: every point is stored at its real time, dispatch sees it",
    async (_, out) => {
      const w = world(out);
      w.open();
      w.hear();
      await w.drive(20);
      await w.flush();
      expect(w.lost()).toBe(false);
      expect(w.requests.filter((r) => r.status !== 200)).toEqual([]);
      expect(w.ignored()).toBe(0);
      expect(w.points().length).toBeGreaterThanOrEqual(39);
      expect(w.worst()).toBeLessThanOrEqual(12_000);
    },
  );

  it("T13 R402 a clock set 10 minutes ahead while on duty without network: nothing is lost, the points are dated again", async () => {
    const w = world(0);
    w.open();
    w.hear();
    await w.drive(2);
    w.network("down");
    w.setPhone(10 * MIN);
    await w.drive(5);
    w.network("up");
    await w.drive(2);
    await w.flush();
    expect(w.waiting()).toBe(0);
    expect(w.ignored()).toBe(0);
    expect(w.points().length).toBeGreaterThanOrEqual(18);
    // The point sent in the first minute of doubt keeps the time it left with.
    expect(w.points().filter((p) => Math.abs(p.at - p.taken) > 12_000).length).toBeLessThanOrEqual(
      1,
    );
    expect(w.lost()).toBe(false);
  });

  it("T13 R305 the clock set back while the app was closed, reopened without network: one point goes first, the others follow at their real time", async () => {
    const w = world(0);
    w.open();
    w.hear();
    w.setPhone(-10 * MIN);
    localStorage.setItem(CLOCK_KEY, JSON.stringify({ offset: 0, floor: 0, sent: 0 }));
    w.open();
    w.network("down");
    await w.drive(30);
    w.network("up");
    await w.flush();
    expect(w.requests.map((r) => [r.status, r.ids.length])).toEqual([
      [200, 1],
      [200, 59],
    ]);
    const wrong = w.points().filter((p) => Math.abs(p.at - p.taken) > 12_000);
    expect(wrong.length + w.ignored()).toBeLessThanOrEqual(1);
    expect(w.lost()).toBe(false);
  });

  it("T13 R402 no clock kept, 10 minutes ahead, the first answer lost: refused once, then dated again under the same ids", async () => {
    const w = world(10 * MIN);
    w.open();
    w.network("answerLost");
    await w.drive(3);
    w.network("up");
    await w.flush();
    expect(w.requests.map((r) => r.status).filter((s) => s === 409)).toEqual([]);
    expect(w.requests.at(-1)!.status).toBe(200);
    expect(w.requests.at(-1)!.ids).toContain("e1");
    expect(w.points()).toHaveLength(6);
    expect(w.worst()).toBeLessThanOrEqual(12_000);
  });

  it("T13 R402 a point the server took and whose answer was lost keeps its id and time: no 409, no point twice", async () => {
    const w = world(-10 * MIN);
    w.open();
    w.hear();
    w.network("answerLost");
    await w.drive(2);
    w.sleep(5);
    w.network("up");
    await w.drive(3);
    await w.flush();
    expect(w.requests.map((r) => r.status).filter((s) => s !== 200)).toEqual([]);
    expect(new Set(w.points().map((p) => p.taken)).size).toBe(w.points().length);
    expect(w.worst()).toBeLessThanOrEqual(12_000);
  });

  it("T13 R402 a point sent in doubt whose answer was lost keeps its time, even once another answer set the clock", async () => {
    const w = world(4 * MIN);
    w.open();
    w.network("answerLost");
    await w.drive(2);
    w.hear();
    w.network("up");
    await w.drive(2);
    await w.flush();
    expect(w.requests.map((r) => r.status)).not.toContain(409);
    expect(w.points()).toHaveLength(w.made());
  });

  it.each([
    [14_000, 0],
    [10_000, 3],
    [9_000, 0],
    [7_000, 20],
    [5_000, 0],
    [3_000, 3],
  ])(
    "T13 R402 screen locked (%i ms counted of 15 s, a fix %i s late) without network, the wrong clock put right as the network returns: the points taken before keep their real time",
    async (counted, late) => {
      const w = world(-10 * MIN);
      w.open();
      w.hear();
      await w.drive(2, counted);
      w.network("down");
      await w.drive(40, counted);
      w.setPhone(0);
      w.sleep(late / 60);
      await w.drive(1, counted);
      w.network("up");
      await w.drive(4, counted);
      await w.flush();
      expect(w.waiting() + w.ignored()).toBe(0);
      expect(w.requests.filter((r) => r.status !== 200)).toEqual([]);
      expect(w.points()).toHaveLength(w.made());
      expect(w.worst()).toBeLessThanOrEqual(30_000);
      expect(w.lost()).toBe(false);
    },
  );

  it("T13 R305 the first answers too slow to set the clock: the other points wait for one that does, three sends at most", async () => {
    const w = world(0);
    w.setPhone(-90 * MIN);
    localStorage.setItem(CLOCK_KEY, JSON.stringify({ offset: 0, floor: 0, sent: 0 }));
    w.open();
    w.network("down");
    await w.drive(20);
    w.network("up");
    w.slow(true);
    await w.flush();
    expect(w.waiting()).toBe(39);
    w.slow(false);
    await w.flush();
    expect(w.waiting()).toBe(0);
    const wrong = w.points().filter((p) => Math.abs(p.at - p.taken) > 30_000).length;
    expect(wrong + w.ignored()).toBeLessThanOrEqual(2);

    localStorage.setItem(CLOCK_KEY, JSON.stringify({ offset: 0, floor: 0, sent: 0 }));
    w.open();
    w.network("down");
    await w.drive(20);
    w.network("up");
    w.slow(true);
    for (let i = 0; i < 3; i += 1) await w.flush();
    expect(w.waiting()).toBe(0);
  });

  it("T13 a phone that dozes, its clock right: still one request a minute", async () => {
    const w = world(0);
    w.open();
    w.hear();
    await w.drive(60, 7_000);
    expect(w.requests.length).toBeLessThanOrEqual(61);
    expect(w.worst()).toBeLessThanOrEqual(12_000);
  });

  /** The order of events is random, from a fixed seed. SEEDS=100 before and after a change of the clock or the sender. */
  const seeds = Number(process.env.SEEDS ?? 10);
  it.each(["awake", "asleep"] as const)(
    "T13 R402 R305 seeded runs, %s: clock jumps, cuts, lost answers: every point reaches the server once, dispatch sees the driver",
    async (kind) => {
      const report: string[] = [];
      for (let seed = 1; seed <= seeds * 10; seed += 1) {
        localStorage.removeItem(CLOCK_KEY);
        let state = seed * 7919;
        const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
        const jump = () => Math.round((random() - 0.5) * 40 * MIN);
        const w = world(jump());
        w.open();
        w.hear();
        for (let step = 0; step < 12; step += 1) {
          const what = random();
          if (what < 0.25) w.setPhone(jump());
          else if (what < 0.7) w.network(what < 0.4 ? "down" : what < 0.5 ? "answerLost" : "up");
          else if (what < 0.8 && kind === "asleep") w.sleep(random() * 8);
          await w.drive(
            1 + Math.floor(random() * 4),
            kind === "asleep" ? 3_000 + Math.floor(random() * 12_000) : undefined,
          );
        }
        w.network("up");
        await w.drive(3);
        await w.flush();
        const conflicts = w.requests.filter((r) => r.status === 409).length;
        const missing = w.made() - w.points().length - w.ignored();
        // A point that goes first in doubt keeps the time it left with. A sleep and a clock set forward in one cut look the same.
        const far =
          w.points().filter((p) => Math.abs(p.at - p.taken) > 30_000).length + w.ignored();
        const wrong = kind === "awake" && far > w.first();
        if (conflicts || missing || w.waiting() || w.lost() || wrong)
          report.push(
            `${kind} ${seed}: 409=${conflicts} missing=${missing} waiting=${w.waiting()} lost=${w.lost()} far=${far} first=${w.first()} worst=${w.worst()} ignored=${w.ignored()} of ${w.made()}`,
          );
      }
      expect(report).toEqual([]);
    },
  );
});
