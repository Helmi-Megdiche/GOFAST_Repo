import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PositionItem, PositionSendResult } from "../data/ports";
import { createPositionSender } from "./sender";

const T0 = Date.UTC(2026, 11, 16, 10, 0, 0);
const sample = (n: number) => ({ lat: 36.8, lng: 10.18, accuracyM: 12, at: T0 + n * 1000 });

/** A phone whose clock is right and known to be (the others: `wrong-clock.test.ts`). */
const rightClock = (now: () => number) => ({
  nowMs: now,
  offsetMs: () => 0,
  certain: () => "yes" as const,
});

function setup(answers: PositionSendResult[] = []) {
  const calls: PositionItem[][] = [];
  let n = 0;
  const onEnded = vi.fn();
  const sender = createPositionSender({
    send: async (items) => {
      calls.push(items);
      return answers.shift() ?? { kind: "ok", recorded: items.length, ignored: 0 };
    },
    uuid: () => `id-${++n}`,
    clock: rightClock(Date.now),
    onEnded,
  });
  return { sender, calls, onEnded };
}

// The phone's clock is after every sample below: a fix is never read in the future.
beforeEach(() => vi.useFakeTimers({ now: T0 + 3 * 3_600_000 }));
afterEach(() => vi.useRealTimers());

describe("T13 LIV-02 position sender", () => {
  it("T13 keeps one point per 30 s at most, with the sample's own time as occurred_at", async () => {
    const { sender } = setup([{ kind: "unavailable" }]);
    sender.start();
    sender.add(sample(0));
    sender.add(sample(10));
    sender.add(sample(29));
    sender.add(sample(30));
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.size()).toBe(2);
  });

  it("T13 sends right after the first point, then every 60 s", async () => {
    const { sender, calls } = setup();
    sender.start();
    sender.add(sample(0));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]!.occurredAt).toBe(new Date(T0).toISOString());
    sender.add(sample(30));
    sender.add(sample(60));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toHaveLength(2);
  });

  it("T13 at most 100 per request, and the buffer holds 240 (the oldest dropped first)", async () => {
    const { sender, calls } = setup([{ kind: "unavailable" }]);
    sender.start();
    sender.add(sample(0));
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 1; i < 300; i += 1) sender.add(sample(i * 30));
    expect(sender.size()).toBe(240);
    await sender.flush();
    expect(calls.slice(1).map((c) => c.length)).toEqual([100, 100, 40]);
    expect(calls[1]![0]!.eventId).toBe("id-61");
    expect(sender.size()).toBe(0);
  });

  it("T13 a lost answer keeps the points and the retry reuses the same event ids and times", async () => {
    const { sender, calls } = setup([{ kind: "unavailable" }, { kind: "unavailable" }]);
    sender.start();
    sender.add(sample(0));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(calls[0]);
    expect(sender.size()).toBe(0);
  });

  it("T13 400 on items[1].occurred_at drops that item only, the others go next tick", async () => {
    const { sender, calls } = setup([
      { kind: "ok", recorded: 1, ignored: 0 },
      { kind: "invalid", indexes: [1] },
    ]);
    sender.start();
    sender.add(sample(0));
    await vi.advanceTimersByTimeAsync(0);
    for (const n of [30, 60, 90]) sender.add(sample(n));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls[1]!.map((i) => i.eventId)).toEqual(["id-2", "id-3", "id-4"]);
    expect(sender.size()).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls[2]!.map((i) => i.eventId)).toEqual(["id-2", "id-4"]);
    expect(sender.size()).toBe(0);
  });

  it("T13 LIV-02 a point is dated when the phone read it, not when it was handed over, and never after now", async () => {
    const { sender, calls } = setup();
    sender.start();
    sender.add({ ...sample(0), at: Date.now() - 40_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[0]![0]!.occurredAt).toBe(new Date(Date.now() - 40_000).toISOString());
    sender.stop();
    sender.start();
    sender.add({ ...sample(0), at: Date.now() + 40_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[1]![0]!.occurredAt).toBe(new Date().toISOString());
  });

  it("T13 R402 a point still refused as in the future once dated again is dropped alone: it does not hold the others", async () => {
    const ahead: PositionSendResult = { kind: "invalid", indexes: [0], ahead: true };
    const { sender, calls } = setup([{ kind: "unavailable" }, ahead, ahead]);
    sender.start();
    sender.add(sample(0));
    sender.add(sample(30));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls[3]!.map((i) => i.eventId)).toEqual(["id-2"]);
    expect(sender.size()).toBe(0);
  });

  it("T13 409 eventReused drops the batch", async () => {
    const { sender } = setup([{ kind: "conflict" }]);
    sender.start();
    sender.add(sample(0));
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.size()).toBe(0);
  });

  it("T13 401 or 403 stops the sender, empties it and tells onEnded", async () => {
    const { sender, calls, onEnded } = setup([{ kind: "ended" }]);
    sender.start();
    sender.add(sample(0));
    await vi.advanceTimersByTimeAsync(0);
    expect(onEnded).toHaveBeenCalledTimes(1);
    sender.add(sample(60));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(1);
    expect(sender.size()).toBe(0);
  });

  it("T13 LIV-02 stop() clears the buffer and the timer: nothing is kept after duty", async () => {
    const { sender, calls } = setup([{ kind: "unavailable" }]);
    sender.start();
    sender.add(sample(0));
    sender.add(sample(30));
    await vi.advanceTimersByTimeAsync(0);
    sender.stop();
    expect(sender.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(calls).toHaveLength(1);
  });

  it("T13 an answer that comes after stop() is ignored", async () => {
    let release: (r: PositionSendResult) => void = () => {};
    const onEnded = vi.fn();
    const sender = createPositionSender({
      send: () => new Promise((resolve) => (release = resolve)),
      onEnded,
    });
    sender.start();
    sender.add(sample(0));
    sender.stop();
    release({ kind: "ended" });
    await vi.advanceTimersByTimeAsync(0);
    expect(onEnded).not.toHaveBeenCalled();
  });

  it("T13 a sample time that goes backwards (phone clock moved back) is a new start and is kept", async () => {
    const { sender } = setup([{ kind: "unavailable" }]);
    sender.start();
    sender.add(sample(100));
    sender.add(sample(10)); // clock moved back: kept
    sender.add(sample(20)); // 10 s after the new start: dropped
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.size()).toBe(2);
  });
});

describe("T13 LIV-02 sending when background timers do not fire", () => {
  const sample = (at: number) => ({ lat: 36.8, lng: 10.18, accuracyM: 9, at });
  const setupClock = () => {
    let at = 0;
    const sent: string[] = [];
    const send = vi.fn(async (items: { eventId: string }[]) => {
      sent.push(...items.map((i) => i.eventId));
      return { kind: "ok" as const, recorded: items.length, ignored: 0 };
    });
    let n = 0;
    const sender = createPositionSender({
      send,
      uuid: () => `e${n++}`,
      now: () => at,
      clock: rightClock(() => at),
    });
    return {
      sender,
      send,
      sent,
      step: async (ms: number) => {
        at += ms;
        sender.add(sample(at));
        for (let i = 0; i < 10; i++) await Promise.resolve();
      },
    };
  };

  it("T13 LIV-02 with an interval that never fires, a new point sends once 60 s passed since the last attempt", async () => {
    vi.useFakeTimers();
    const { sender, send, sent, step } = setupClock();
    sender.start();
    for (let i = 0; i < 9; i++) await step(15_000);
    // First point at once (15 s), then at 75 s and 135 s.
    expect(send).toHaveBeenCalledTimes(3);
    expect(new Set(sent).size).toBe(sent.length);
    sender.stop();
    vi.useRealTimers();
  });

  it("T13 LIV-02 a phone clock set back one hour does not hold the points until it catches up", async () => {
    vi.useFakeTimers();
    const { sender, send, step } = setupClock();
    sender.start();
    for (let i = 0; i < 5; i++) await step(15_000);
    const before = send.mock.calls.length;
    await step(-3_600_000);
    for (let i = 0; i < 4; i++) await step(15_000);
    expect(send.mock.calls.length).toBeGreaterThan(before);
    sender.stop();
    vi.useRealTimers();
  });

  it("T13 when the interval does fire, no point is sent twice", async () => {
    vi.useFakeTimers();
    const { sender, send, sent, step } = setupClock();
    sender.start();
    for (let i = 0; i < 16; i++) {
      await step(15_000);
      await vi.advanceTimersByTimeAsync(15_000);
    }
    expect(new Set(sent).size).toBe(sent.length);
    expect(send.mock.calls.length).toBeLessThanOrEqual(5);
    sender.stop();
    vi.useRealTimers();
  });
});
