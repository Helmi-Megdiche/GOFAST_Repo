import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as PhotoStoreModule from "./photo-store";
import type * as StorageModule from "./storage";
import { itemId, loadQueue, queueKey, saveQueue } from "./offline-queue";
import {
  DeliverySender,
  DRAIN_CAP_MS,
  resetSenders,
  RETRY_MS,
  senderFor,
  STUCK_TRIES,
  type MissionEnd,
  type Outcome,
  type PendingAction,
  type SubmitOptions,
} from "./delivery-sender";
import { missionView } from "./mission-view";
import { createDriverClock, type DriverClock } from "./server-clock";
import type { Mission } from "@/lib/data";

const port = {
  submitProof: vi.fn(),
  uploadPhoto: vi.fn(),
  deliveryFailed: vi.fn(),
  arrived: vi.fn(),
  pickedUp: vi.fn(),
  pickupFailed: vi.fn(),
};
const cash = { enterMissionCash: vi.fn() };
vi.mock("@/lib/data", () => ({ missionPort: () => port, cashPort: () => cash }));
const broken = vi.hoisted(() => ({ put: false, hang: false, row: false }));
const files = vi.hoisted(() => new Map<string, unknown>());
vi.mock("./storage", async (original) => {
  const real = await original<typeof StorageModule>();
  return {
    ...real,
    writeItem: (key: string, value: string) => !broken.row && real.writeItem(key, value),
  };
});
vi.mock("./photo-store", async (original) => {
  const real = await original<typeof PhotoStoreModule>();
  const { memoryPhotoBackend } = await import("./photo-store.fake");
  const { backend } = memoryPhotoBackend(files as never);
  const put = backend.put;
  backend.put = async (id, photo) => {
    if (broken.hang) await new Promise(() => {});
    if (broken.put) throw new Error("full");
    await put(id, photo);
  };
  return { ...real, photoStore: real.createPhotoStore(backend) };
});

const NOW = "2026-12-09T10:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(NOW) + seconds * 1000).toISOString();

/**
 * The server facts, per mission: a proof dated before an earlier-recorded proof or failed delivery of the same mission is refused
 * for good, the cash of a mission that is not finished is refused, and an event id or key sent again changes nothing (also once the
 * mission is finished). A mission is `accepted`, `arrived` (the default here) or finished: proofs, failed deliveries, `pickedUp` and
 * `pickupFailed` need `arrived`, else `illegalMove`.
 */
function fakeServer() {
  const latest = new Map<string, number>();
  const events = new Map<string, unknown>();
  const server = {
    offline: false,
    /** Missions whose requests are held until `release`. */
    held: new Set<string>(),
    waiting: [] as { mission: string; go: () => void }[],
    down: new Set<string>(),
    /** Missions whose uploads run out of time: the API adapter words it like no network. */
    slow: new Set<string>(),
    /** What had an effect, in order: `m1 photo p1`. */
    effects: [] as string[],
    requests: [] as string[],
    codes: { wrong: false },
    release(mission: string) {
      server.held.delete(mission);
      for (const w of server.waiting.filter((w) => w.mission === mission)) w.go();
      server.waiting = server.waiting.filter((w) => w.mission !== mission);
    },
    finishedAfter: new Map<string, number>(),
    handled: new Map<string, number>(),
    /** `accepted` until its arrival, or `finished` after a pickup event. Absent: `arrived`. */
    state: new Map<string, "accepted" | "arrived" | "finished">(),
    /** What was asked of a mission that had not arrived yet. */
    early: [] as string[],
    /** The effect happens and the answer is lost, once per mission. */
    lost: new Set<string>(),
    /** When a mission was accepted, in seconds: an event dated before it is refused with 400. Absent: long ago. */
    acceptedAt: new Map<string, number>(),
    /** The server's time, in seconds: an event dated more than 5 minutes after it is refused with 400. */
    now: 0,
    /** What the phone takes for the server's time, while it could not read it. */
    readNow: null as number | null,
    notOffered: new Set<string>(),
    /** What a finished delivery has to collect, by mission. Absent: 48,500 TND. */
    cash: new Map<string, number | null>(),
    /**
     * Set by a test of the phone's clock: called on every answer, and the server then judges the times of proofs and failures as the
     * real one does.
     */
    heard: null as (() => void) | null,
  };
  const gate = async (mission: string, what: string) => {
    server.requests.push(`${mission} ${what}`);
    if (server.held.has(mission))
      await new Promise<void>((go) => server.waiting.push({ mission, go }));
    if (server.offline) return "offline" as const;
    if (server.down.has(mission)) return "unavailable" as const;
    if (!server.lost.has(mission)) server.heard?.();
    return null;
  };
  const serverNow = () => at(server.readNow ?? server.now);
  const beforeAcceptance = (mission: string, occurredAt: string) =>
    server.acceptedAt.has(mission) &&
    Date.parse(occurredAt) < Date.parse(at(server.acceptedAt.get(mission)!));
  const ahead = (occurredAt: string) =>
    Date.parse(occurredAt) > Date.parse(at(server.now)) + 5 * 60_000;
  const status = (mission: string) =>
    (server.handled.get(mission) ?? 0) >= (server.finishedAfter.get(mission) ?? 99)
      ? "finished"
      : (server.state.get(mission) ?? "arrived");
  const answeredAt = () => (server.heard === null ? NOW : serverNow());
  /** The times of the proofs and failures, by event id: the same id with another time is refused. */
  const stamps = new Map<string, string>();
  /** A refusal for the time of a proof or a failed delivery, with nothing written; null: the time passes. */
  const timeRefusal = (mission: string, eventId: string, occurredAt: string) => {
    if (server.heard === null) return null;
    const known = stamps.get(eventId);
    if (known !== undefined)
      return known === occurredAt
        ? null
        : { ok: false, reason: "eventReused", serverNow: serverNow() };
    if (beforeAcceptance(mission, occurredAt) || ahead(occurredAt))
      return { ok: false, reason: "invalidTime", serverNow: serverNow() };
    stamps.set(eventId, occurredAt);
    return null;
  };
  const notArrived = (mission: string, what: string) => {
    if (status(mission) !== "accepted") return false;
    server.early.push(`${mission} ${what}`);
    return true;
  };
  /** The mission events: replayed by id, type and time, else they need the step before. */
  const move = async (
    mission: string,
    type: "arrived" | "pickedUp" | "pickupFailed",
    event: { eventId: string; occurredAt: string },
  ) => {
    const no = await gate(mission, type);
    if (no !== null) return { ok: false, reason: no, serverNow: NOW };
    const extra =
      type === "pickedUp" && server.notOffered.has(mission) ? { deliveryOffered: false } : {};
    const seen = events.get(event.eventId) as string | undefined;
    const stamp = `${type} ${event.occurredAt}`;
    if (seen !== undefined && seen !== stamp)
      return { ok: false, reason: "eventReused", serverNow: NOW };
    if (seen === undefined) {
      // 400 `occurred_at`: nothing is written, the event id stays free.
      if (beforeAcceptance(mission, event.occurredAt) || ahead(event.occurredAt))
        return { ok: false, reason: "invalidTime", serverNow: serverNow() };
      if (type !== "arrived" && notArrived(mission, type))
        return { ok: false, reason: "illegalMove", serverNow: NOW };
      if (status(mission) !== (type === "arrived" ? "accepted" : "arrived"))
        return { ok: false, reason: "illegalMove", serverNow: NOW };
      events.set(event.eventId, stamp);
      server.state.set(mission, type === "arrived" ? "arrived" : "finished");
      // A proof dated before the arrival is refused, as one dated before an earlier proof.
      if (type === "arrived") latest.set(mission, Date.parse(event.occurredAt));
      server.effects.push(`${mission} ${type}`);
    }
    if (server.lost.delete(mission)) return { ok: false, reason: "offline", serverNow: NOW };
    return { ok: true, mission: { status: status(mission) }, serverNow: NOW, ...extra };
  };
  port.arrived.mockImplementation((mission: string, event) => move(mission, "arrived", event));
  port.pickedUp.mockImplementation((mission: string, event) => move(mission, "pickedUp", event));
  port.pickupFailed.mockImplementation((mission: string, event) =>
    move(mission, "pickupFailed", event),
  );
  port.uploadPhoto.mockImplementation(async (mission: string, _b: Blob, key: string) => {
    const no = await gate(mission, `upload ${key}`);
    if (server.slow.has(mission)) return { ok: false, reason: "unavailable", offline: true };
    if (no !== null) return { ok: false, reason: "unavailable", offline: no === "offline" };
    if (!events.has(key)) events.set(key, { ok: true, photoId: `id-${key}` });
    return events.get(key);
  });
  port.submitProof.mockImplementation(
    async (
      mission: string,
      parcel: string,
      request: {
        eventId: string;
        occurredAt: string;
        clientSentAt: string;
        proof: { kind: string; code?: string };
      },
    ) => {
      const no = await gate(mission, `${request.proof.kind} ${parcel}`);
      if (no !== null) return { ok: false, reason: no, serverNow: NOW };
      const refusedTime = timeRefusal(mission, request.eventId, request.occurredAt);
      if (refusedTime !== null) return refusedTime;
      if (events.has(request.eventId)) return events.get(request.eventId);
      if (notArrived(mission, "proof")) return { ok: false, reason: "illegalMove", serverNow: NOW };
      let answer: unknown;
      if (request.proof.kind === "code" && server.codes.wrong)
        answer = { ok: false, reason: "codeInvalid", attemptsLeft: 4, serverNow: NOW };
      else {
        const time = Date.parse(request.occurredAt);
        const late =
          time < (latest.get(mission) ?? 0) || beforeAcceptance(mission, request.occurredAt);
        const untrusted =
          server.heard !== null &&
          Math.abs(Date.parse(request.clientSentAt) - Date.parse(at(server.now))) > 5 * 60_000;
        latest.set(mission, Math.max(time, latest.get(mission) ?? 0));
        if (!late && !untrusted) {
          server.effects.push(`${mission} ${request.proof.kind} ${parcel}`);
          server.handled.set(mission, (server.handled.get(mission) ?? 0) + 1);
        }
        answer = {
          ok: true,
          status: late || untrusted ? "rejected" : "verified",
          reason: untrusted ? "clockUntrusted" : late ? "timeOutOfWindow" : null,
          missionStatus: status(mission),
          serverNow: answeredAt(),
        };
      }
      events.set(request.eventId, answer);
      if (server.lost.delete(mission)) return { ok: false, reason: "offline", serverNow: NOW };
      return answer;
    },
  );
  port.deliveryFailed.mockImplementation(
    async (
      mission: string,
      failure: { eventId: string; occurredAt: string; parcels: { parcelId: string }[] },
    ) => {
      const no = await gate(mission, "failure");
      if (no !== null) return { ok: false, reason: no, serverNow: NOW };
      const refusedTime = timeRefusal(mission, failure.eventId, failure.occurredAt);
      if (refusedTime !== null) return refusedTime;
      if (events.has(failure.eventId)) return events.get(failure.eventId);
      if (notArrived(mission, "failure"))
        return { ok: false, reason: "illegalMove", serverNow: NOW };
      latest.set(mission, Math.max(Date.parse(failure.occurredAt), latest.get(mission) ?? 0));
      server.effects.push(`${mission} failure ${failure.parcels.map((p) => p.parcelId).join("+")}`);
      server.handled.set(mission, (server.handled.get(mission) ?? 0) + failure.parcels.length);
      const handedOver = server.effects.some(
        (e) => e.startsWith(`${mission} code `) || e.startsWith(`${mission} photo `),
      );
      const answer = {
        ok: true,
        mission: {
          status: status(mission),
          cashMillimes: server.cash.has(mission) ? server.cash.get(mission) : 48_500,
          items: [...(handedOver ? [{ outcome: "delivered" }] : []), { outcome: "failed" }],
        },
        serverNow: NOW,
      };
      events.set(failure.eventId, answer);
      if (server.lost.delete(mission)) return { ok: false, reason: "offline", serverNow: NOW };
      return answer;
    },
  );
  cash.enterMissionCash.mockImplementation(async (mission: string, _e: unknown, key: string) => {
    const no = await gate(mission, "cash");
    if (no !== null) return { ok: false, reason: no };
    if (events.has(key)) return events.get(key);
    notArrived(mission, "cash");
    if (status(mission) !== "finished") return { ok: false, reason: "notFinished" };
    // The driver may type it in both tabs: the server keeps the first.
    if (server.effects.includes(`${mission} cash`)) return { ok: false, reason: "alreadyEntered" };
    server.effects.push(`${mission} cash`);
    events.set(key, { ok: true });
    return { ok: true };
  });
  return server;
}

let server: ReturnType<typeof fakeServer>;
const deps = { noteServerTime: vi.fn(), refresh: vi.fn(() => Promise.resolve()) };
const app = (driverId = "d1") => {
  const sender = senderFor(driverId);
  sender.start(deps);
  return sender;
};
let n = 0;
type Made = { action: PendingAction; options: SubmitOptions };
function photo(missionId: string, parcelId: string, seconds: number): Made {
  const id = `${missionId}-${parcelId}-${(n += 1)}`;
  return {
    action: {
      kind: "proof",
      missionId,
      parcelId,
      trackingCode: "FG-X",
      request: {
        eventId: `e-${id}`,
        occurredAt: at(seconds),
        clientSentAt: at(seconds),
        proof: { kind: "photo", photoId: `k-${id}` },
      },
      photos: [{ key: `k-${id}`, file: `f-${id}`, bytes: 1, photoId: null }],
    },
    options: { files: [{ id: `f-${id}`, blob: new Blob(["x"]) }] },
  };
}
function code(
  missionId: string,
  parcelId: string,
  seconds: number,
  result: "match" | "wrong" | "locked" | "expired" | "none" = "match",
): Made & { run: ReturnType<typeof vi.fn> } {
  const run = vi.fn(async () => ({ result }));
  return {
    run,
    action: {
      kind: "proof",
      missionId,
      parcelId,
      trackingCode: "FG-X",
      request: {
        eventId: `c-${(n += 1)}`,
        occurredAt: at(seconds),
        clientSentAt: at(seconds),
        proof: { kind: "code", code: "4821", checkedOffline: false, offlineFailedAttempts: 0 },
      },
    },
    options: { check: { run, maxAttempts: 3 } },
  };
}
function failure(missionId: string, parcelIds: string[], seconds: number): Made {
  const id = `${missionId}-${(n += 1)}`;
  return {
    action: {
      kind: "failure",
      missionId,
      trackingCode: "FG-X",
      failure: {
        eventId: `x-${id}`,
        occurredAt: at(seconds),
        parcels: parcelIds.map((parcelId) => ({
          parcelId,
          reasonCode: "recipientAbsent" as const,
          photoId: `k-${id}-${parcelId}`,
          offlineFailedAttempts: 0,
        })),
      },
      photos: parcelIds.map((p) => ({
        key: `k-${id}-${p}`,
        file: `f-${id}`,
        bytes: 1,
        photoId: null,
      })),
    },
    options: { files: [{ id: `f-${id}`, blob: new Blob(["x"]) }] },
  };
}
function arrival(missionId: string, seconds: number): Made {
  return {
    action: {
      kind: "arrival",
      missionId,
      trackingCode: "FG-X",
      event: { eventId: `a-${(n += 1)}`, occurredAt: at(seconds) },
    },
    options: {},
  };
}
function pickup(missionId: string, seconds: number, cashMillimes: number | null = null): Made {
  return {
    action: {
      kind: "pickup",
      missionId,
      trackingCode: "FG-X",
      event: { eventId: `k-${(n += 1)}`, occurredAt: at(seconds), barcodes: ["FG-X-1"] },
      cashMillimes,
    },
    options: {},
  };
}
function pickupFail(missionId: string, seconds: number): Made {
  const id = `${missionId}-${(n += 1)}`;
  return {
    action: {
      kind: "pickupFailure",
      missionId,
      trackingCode: "FG-X",
      failure: {
        eventId: `z-${id}`,
        occurredAt: at(seconds),
        reasonCode: "recipientAbsent",
        photoId: `k-${id}`,
      },
      photos: [{ key: `k-${id}`, file: `f-${id}`, bytes: 1, photoId: null }],
    },
    options: { files: [{ id: `f-${id}`, blob: new Blob(["x"]) }] },
  };
}
/** Submits, and records the outcome when it comes. */
function send(sender: DeliverySender, made: Made, extra: SubmitOptions = {}) {
  const got: { out: Outcome | null } = { out: null };
  void sender
    .submit(made.action, { ...made.options, ...extra })
    .then((out) => void (got.out = out));
  return got;
}
const money = (missionId: string) => ({
  missionId,
  trackingCode: "FG-X",
  collectedMillimes: null,
  expectedMillimes: 48_500,
});
const items = (driverId = "d1") => loadQueue(driverId).items;
const idOfFirst = (sender: DeliverySender) => itemId(sender.getSnapshot().state.items[0]!);
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await tick();
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  resetSenders();
  localStorage.clear();
  files.clear();
  broken.put = false;
  broken.hang = false;
  broken.row = false;
  server = fakeServer();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("LIV-10 arrival, pickup and failed pickup wait in the queue too", () => {
  const accepted = (...missions: string[]) => {
    for (const m of missions) server.state.set(m, "accepted");
  };
  const problems = () => loadQueue("d1").problems;
  /** A whole pickup without network: arrive, collect with cash, enter the cash. */
  async function offlinePickup(mission = "m1") {
    accepted(mission);
    server.offline = true;
    const sender = app();
    const got = [send(sender, arrival(mission, 1))];
    await vi.waitFor(() => expect(got[0]!.out).toMatchObject({ kind: "kept" }));
    got.push(send(sender, pickup(mission, 2, 48_500)));
    await vi.waitFor(() => expect(got[1]!.out).toMatchObject({ kind: "kept" }));
    sender.queueCash(money(mission));
    await flush();
    return { sender, got };
  }

  it("T16 LIV-10 R402 the arrival goes first, then the proofs by press, the cash last", async () => {
    accepted("m1");
    server.finishedAfter.set("m1", 2);
    server.offline = true;
    const sender = app();
    send(sender, arrival("m1", 1));
    send(sender, photo("m1", "p1", 2));
    send(sender, photo("m1", "p2", 3));
    sender.queueCash(money("m1"));
    await flush();
    server.offline = false;
    await sender.retry();
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1", "m1 photo p2", "m1 cash"]);
    expect(server.early).toEqual([]);
    expect(items()).toEqual([]);
  });

  it("R402 LIV-10 a clock set back before the proof: the arrival still goes first, the server refuses the proof as it does online, and the driver is told", async () => {
    accepted("m1");
    server.offline = true;
    const sender = app();
    send(sender, arrival("m1", 100));
    send(sender, photo("m1", "p1", 5));
    await flush();
    server.offline = false;
    await sender.retry();
    expect(server.requests.filter((r) => r === "m1 arrived" || r === "m1 photo p1").at(-1)).toBe(
      "m1 photo p1",
    );
    expect(server.effects).toEqual(["m1 arrived"]);
    expect(server.early).toEqual([]);
    expect(problems()["m1:p1"]).toMatchObject({
      problem: { kind: "rejected", reason: "timeOutOfWindow" },
    });
  });

  describe("the phone's clock is wrong: an event refused for its time only is dated again", () => {
    const sentAt = (call: { mock: { calls: unknown[][] } }) =>
      call.mock.calls.map((c) => (c[1] as { occurredAt: string }).occurredAt);
    const sentIds = (call: { mock: { calls: unknown[][] } }) =>
      new Set(call.mock.calls.map((c) => (c[1] as { eventId: string }).eventId));

    it("R402 LIV-10 slow clock: the arrival takes the time of the proof behind it, and no proof is lost", async () => {
      accepted("m1");
      server.acceptedAt.set("m1", 10);
      server.finishedAfter.set("m1", 2);
      server.now = 200;
      server.offline = true;
      const sender = app();
      send(sender, arrival("m1", 5));
      send(sender, photo("m1", "p1", 20));
      send(sender, photo("m1", "p2", 30));
      sender.queueCash(money("m1"));
      await flush();
      port.arrived.mockClear();
      server.offline = false;
      await sender.retry();
      expect(server.effects).toEqual(["m1 arrived", "m1 photo p1", "m1 photo p2", "m1 cash"]);
      expect(sentAt(port.arrived)).toEqual([at(5), at(20)]);
      expect(sentIds(port.arrived).size).toBe(1);
      expect(problems()).toEqual({});
      expect(items()).toEqual([]);
    });

    it.each([
      ["slow", 5, 200],
      ["fast", 700, 60],
    ])(
      "T27 LIV-10 %s clock: a whole pickup and its cash pass, dated by the server's time",
      async (_name, pressed, now) => {
        accepted("m1");
        server.acceptedAt.set("m1", 10);
        server.now = now;
        server.offline = true;
        const sender = app();
        send(sender, arrival("m1", pressed));
        send(sender, pickup("m1", pressed + 2, 48_500));
        await flush();
        sender.queueCash(money("m1"));
        await flush();
        port.arrived.mockClear();
        server.offline = false;
        await sender.retry();
        expect(server.effects).toEqual(["m1 arrived", "m1 pickedUp", "m1 cash"]);
        // A pickup dated ahead of the server too is no time to take.
        expect(sentAt(port.arrived)).toEqual(
          pressed > now ? [at(700), at(60)] : [at(5), at(7), at(200)],
        );
        expect(sentAt(port.pickedUp).at(-1)).toBe(at(now));
        expect(problems()).toEqual({});
        expect(items()).toEqual([]);
      },
    );

    it.each([
      ["slow", 5, 200],
      ["fast", 700, 60],
    ])(
      "R502 LIV-10 %s clock: a failed pickup and its photo pass, the photo uploaded once",
      async (_name, pressed, now) => {
        accepted("m1");
        server.acceptedAt.set("m1", 10);
        server.now = now;
        server.offline = true;
        const sender = app();
        send(sender, arrival("m1", pressed));
        send(sender, pickupFail("m1", pressed + 2));
        await flush();
        server.offline = false;
        port.uploadPhoto.mockClear();
        await sender.retry();
        expect(server.effects).toEqual(["m1 arrived", "m1 pickupFailed"]);
        expect(port.uploadPhoto).toHaveBeenCalledTimes(1);
        expect(problems()).toEqual({});
        await flush();
        expect(files.size).toBe(0);
      },
    );

    it("R402 LIV-10 slow clock: a first proof dated before the acceptance does not take the valid one behind it", async () => {
      accepted("m1");
      server.acceptedAt.set("m1", 10);
      server.now = 200;
      server.offline = true;
      const sender = app();
      send(sender, arrival("m1", 5));
      send(sender, photo("m1", "p1", 8));
      send(sender, photo("m1", "p2", 20));
      await flush();
      port.arrived.mockClear();
      server.offline = false;
      await sender.retry();
      expect(sentAt(port.arrived)).toEqual([at(5), at(8), at(20)]);
      expect(server.effects).toEqual(["m1 arrived", "m1 photo p2"]);
      expect(Object.keys(problems())).toEqual(["m1:p1"]);
    });

    it("T27 LIV-10 fast clock put right before the proof: the arrival takes the proof's time, the cash passes", async () => {
      accepted("m1");
      server.acceptedAt.set("m1", 10);
      server.finishedAfter.set("m1", 1);
      server.now = 200;
      server.offline = true;
      const sender = app();
      send(sender, arrival("m1", 700));
      send(sender, photo("m1", "p1", 100));
      sender.queueCash(money("m1"));
      await flush();
      port.arrived.mockClear();
      server.offline = false;
      await sender.retry();
      expect(sentAt(port.arrived)).toEqual([at(700), at(100)]);
      expect(server.effects).toEqual(["m1 arrived", "m1 photo p1", "m1 cash"]);
      expect(problems()).toEqual({});
    });

    it("LIV-10 while the server's time is not known, everything waits; nothing is refused, and it passes once it is known", async () => {
      accepted("m1");
      server.now = 60;
      server.readNow = 900;
      server.offline = true;
      const sender = app();
      send(sender, arrival("m1", 700));
      send(sender, pickup("m1", 702));
      await flush();
      server.offline = false;
      port.arrived.mockClear();
      await sender.retry();
      // As pressed, with the time of the pickup, with the time read: then the next try.
      expect(sentAt(port.arrived)).toEqual([at(700), at(702), at(900)]);
      expect(server.effects).toEqual([]);
      expect(items()).toHaveLength(2);
      expect(problems()).toEqual({});
      server.readNow = null;
      await sender.retry();
      expect(server.effects).toEqual(["m1 arrived", "m1 pickedUp"]);
      expect(items()).toEqual([]);
    });

    it("LIV-10 an event the server holds with another time (a tab that could not write dated it again) is done, not refused", async () => {
      accepted("m1");
      server.offline = true;
      const sender = app();
      const made = arrival("m1", 1);
      send(sender, made);
      send(sender, photo("m1", "p1", 9));
      await flush();
      server.offline = false;
      const event = (made.action as { event: { eventId: string } }).event;
      await port.arrived("m1", { ...event, occurredAt: at(5) });
      await sender.retry();
      expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
      expect(problems()).toEqual({});
      expect(sender.getSnapshot().state.moved.m1).toBe("arrived");
    });

    it("LIV-10 slow clock: an arrival kept alone is refused and said, not dated later than the next photo of that clock", async () => {
      accepted("m1");
      server.acceptedAt.set("m1", 10);
      server.now = 200;
      server.offline = true;
      const sender = app();
      const left = new AbortController();
      send(sender, arrival("m1", 5), { left: left.signal });
      left.abort();
      await flush();
      server.offline = false;
      await sender.retry();
      expect(items()).toEqual([]);
      expect(problems()["m1:#arrival"]).toMatchObject({ problem: { reason: "invalidTime" } });
      expect(sender.getSnapshot().state.moved.m1).toBeUndefined();
      // Pressed again, past the acceptance: the photo behind it passes.
      send(sender, arrival("m1", 40));
      send(sender, photo("m1", "p1", 50));
      await vi.waitFor(() => expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]));
      expect(problems()).toEqual({});
    });

    it("LIV-10 a tab that cannot write dates its arrival again by the proof the other tab added", async () => {
      accepted("m1");
      server.acceptedAt.set("m1", 10);
      server.now = 200;
      server.offline = true;
      const [stuck, other] = [new DeliverySender("d1"), new DeliverySender("d1")];
      broken.row = true;
      send(stuck, arrival("m1", 5));
      await flush();
      broken.row = false;
      send(other, photo("m1", "p1", 20));
      await flush();
      broken.row = true;
      server.offline = false;
      port.arrived.mockClear();
      await stuck.retry();
      expect(sentAt(port.arrived)).toEqual([at(5), at(20)]);
    });

    it("LIV-10 two tabs: an arrival whose screen waits is dated again when the other tab's proof is behind it", async () => {
      accepted("m1");
      server.acceptedAt.set("m1", 10);
      server.now = 200;
      server.held.add("m1");
      const sender = app();
      const other = new DeliverySender("d1");
      other.start(deps);
      const got = send(sender, arrival("m1", 5));
      await flush();
      send(other, photo("m1", "p1", 20));
      await flush();
      server.release("m1");
      await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "done" }));
      await other.retry();
      expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
      expect(problems()).toEqual({});
    });
  });

  it("R402 LIV-10 a whole pickup without network is sent in order once it is back", async () => {
    const { sender, got } = await offlinePickup();
    expect(got[0]!.out).toMatchObject({ kind: "kept", last: false, due: false });
    expect(got[1]!.out).toMatchObject({ kind: "kept", last: true, due: true });
    expect(loadQueue("d1", { keepDone: true }).finished.m1).toMatchObject({
      kind: "pickup",
      cashMillimes: 48_500,
    });
    server.offline = false;
    await sender.retry();
    expect(server.effects).toEqual(["m1 arrived", "m1 pickedUp", "m1 cash"]);
    expect(items()).toEqual([]);
    expect(problems()).toEqual({});
    expect(sender.getSnapshot().state.moved.m1).toBe("ended");
  });

  it("R502 LIV-10 a failed pickup with its photo waits without network, then goes after the arrival", async () => {
    accepted("m1");
    server.offline = true;
    const sender = app();
    send(sender, arrival("m1", 1));
    const got = send(sender, pickupFail("m1", 2));
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", durable: true }));
    expect(files.size).toBe(1);
    server.offline = false;
    await sender.retry();
    expect(server.effects).toEqual(["m1 arrived", "m1 pickupFailed"]);
    expect(port.pickupFailed.mock.calls.at(-1)![1].photoId).toMatch(/^id-k-/);
    expect(items()).toEqual([]);
    await flush();
    expect(files.size).toBe(0);
  });

  it.each(["at the press", "after the arrival", "after the pickup", "after the cash"])(
    "LIV-10 the app killed %s: every action has exactly one effect",
    async (when) => {
      const { sender } = await offlinePickup();
      server.offline = false;
      if (when !== "at the press") {
        const step = { "after the arrival": "pickedUp", "after the pickup": "cash" }[when];
        if (step !== undefined) {
          // The next request gets no answer before the app dies.
          const hung = () => new Promise<never>(() => {});
          if (step === "cash") cash.enterMissionCash.mockImplementationOnce(hung);
          else port.pickedUp.mockImplementationOnce(hung);
        }
        void sender.retry();
        await flush();
      }
      resetSenders();
      const again = app();
      await again.retry();
      await again.retry();
      expect(server.effects).toEqual(["m1 arrived", "m1 pickedUp", "m1 cash"]);
      expect(items()).toEqual([]);
      expect(problems()).toEqual({});
    },
  );

  it.each(["arrival", "pickup", "failed pickup"])(
    "LIV-10 a lost answer to the %s is one effect",
    async (which) => {
      if (which === "arrival") accepted("m1");
      server.lost.add("m1");
      const sender = app();
      const made =
        which === "arrival"
          ? arrival("m1", 1)
          : which === "pickup"
            ? pickup("m1", 1)
            : pickupFail("m1", 1);
      const got = send(sender, made);
      await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept" }));
      await sender.retry();
      expect(server.effects).toHaveLength(1);
      expect(items()).toEqual([]);
      expect(problems()).toEqual({});
    },
  );

  it("LIV-10 an arrival refused for good (the mission had arrived already) leaves alone: the proof behind is sent and the cash is not withdrawn", async () => {
    server.finishedAfter.set("m1", 1);
    server.offline = true;
    const sender = app();
    const left = new AbortController();
    send(sender, arrival("m1", 1), { left: left.signal });
    send(sender, photo("m1", "p1", 2), { left: left.signal });
    left.abort();
    sender.finish("m1", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 });
    sender.queueCash(money("m1"));
    await flush();
    server.offline = false;
    await sender.retry();
    expect(server.effects).toEqual(["m1 photo p1", "m1 cash"]);
    expect(loadQueue("d1").refused).toEqual({});
    expect(Object.values(problems())).toEqual([
      expect.objectContaining({
        parcelId: "#arrival",
        action: "arrival",
        problem: { kind: "refusal", reason: "illegalMove" },
      }),
    ]);
  });

  it("LIV-10 an arrival refused to its own screen stores nothing", async () => {
    accepted("m1");
    server.acceptedAt.set("m1", 10);
    server.now = 60;
    const got = send(app(), arrival("m1", 1));
    await vi.waitFor(() =>
      expect(got.out).toMatchObject({ kind: "refused", reason: "invalidTime" }),
    );
    expect(problems()).toEqual({});
    expect(items()).toEqual([]);
  });

  it("T27 LIV-10 a pickup refused for good: the cash behind it is refused and the finished row goes", async () => {
    const { sender } = await offlinePickup();
    server.state.set("m1", "finished");
    port.arrived.mockResolvedValueOnce({ ok: true, mission: {}, serverNow: NOW });
    server.offline = false;
    await sender.retry();
    const row = loadQueue("d1", { keepDone: true });
    expect(row.items).toEqual([]);
    expect(row.finished).toEqual({});
    expect(row.refused.m1).toMatchObject({ reason: "notFinished" });
    expect(row.problems["m1:#pickup"]).toMatchObject({ action: "pickup" });
  });

  it("R502 LIV-10 a failed pickup refused for good is said on the mission and its photo removed", async () => {
    accepted("m1");
    server.offline = true;
    const sender = app();
    const left = new AbortController();
    send(sender, pickupFail("m1", 1), { left: left.signal });
    left.abort();
    await flush();
    server.offline = false;
    await sender.retry();
    await flush();
    expect(items()).toEqual([]);
    expect(problems()["m1:#pickup"]).toMatchObject({
      action: "pickupFailure",
      problem: { kind: "refusal", reason: "illegalMove" },
    });
    expect(files.size).toBe(0);
  });

  it("LIV-10 a waiting arrival does not block a proof; one pickup or failed pickup at a time, with no slot in the answer", async () => {
    server.offline = true;
    const sender = app();
    send(sender, arrival("m1", 1));
    const proof = send(sender, photo("m1", "p1", 2));
    await vi.waitFor(() => expect(proof.out).toMatchObject({ kind: "kept" }));
    send(sender, pickup("m2", 3));
    const second = send(sender, pickupFail("m2", 4));
    const again = send(sender, arrival("m1", 5));
    await flush();
    expect(second.out).toEqual({ kind: "waiting", parcelIds: [] });
    // Only real parcels are named: the proof of p1 waits.
    expect(again.out).toEqual({ kind: "waiting", parcelIds: ["p1"] });
    expect(items()).toHaveLength(3);
  });

  it("LIV-10 an arrival answered after the pickup of the other tab does not reopen the mission", async () => {
    accepted("m1");
    const sender = app();
    server.offline = true;
    send(sender, pickup("m1", 2));
    await flush();
    server.offline = false;
    server.state.set("m1", "arrived");
    await sender.retry();
    expect(sender.getSnapshot().state.moved.m1).toBe("ended");
    port.arrived.mockResolvedValueOnce({
      ok: true,
      mission: { status: "finished" },
      serverNow: NOW,
    });
    send(sender, arrival("m1", 1));
    await flush();
    expect(sender.getSnapshot().state.moved.m1).toBe("ended");
  });

  it("T27 LIV-10 the cash typed in the other tab before the pickup's answer is not asked again", async () => {
    const sender = app();
    server.held.add("m1");
    const got = send(sender, pickup("m1", 1, 48_500), {
      mission: { parcelIds: [], cashMillimes: 48_500, someFailed: false },
    });
    await flush();
    const row = loadQueue("d1", { keepDone: true });
    const typed = { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500, cashEntered: true };
    localStorage.setItem(
      queueKey("d1"),
      JSON.stringify({ ...row, finished: { m1: { ...typed, kind: "pickup" } } }),
    );
    server.release("m1");
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "done", due: false }));
    expect(loadQueue("d1", { keepDone: true }).finished.m1).toMatchObject({ cashEntered: true });
  });

  it("LIV-10 two tabs: the arrival of one and the proof of the other go in order", async () => {
    accepted("m1");
    server.offline = true;
    const sender = app();
    const other = new DeliverySender("d1");
    other.start(deps);
    send(sender, arrival("m1", 1));
    await flush();
    send(other, photo("m1", "p1", 2));
    await flush();
    server.offline = false;
    await Promise.all([other.retry(), sender.retry()]);
    await sender.retry();
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
    expect(items()).toEqual([]);
  });

  it("LIV-10 a tab that cannot write sends nothing of a mission ahead of the other tab's arrival", async () => {
    accepted("m1");
    server.offline = true;
    const sender = app();
    broken.row = true;
    sender.clearProblem("m9", "p9");
    send(sender, pickup("m9", 1));
    await flush();
    broken.row = false;
    const other = new DeliverySender("d1");
    other.start(deps);
    send(other, arrival("m1", 1));
    await flush();
    broken.row = true;
    server.offline = false;
    send(sender, photo("m1", "p1", 2));
    await flush();
    expect(server.early).toEqual([]);
  });

  it("LIV-10 signed out in the middle: nothing new leaves, the same driver back sends the rest once", async () => {
    const { sender } = await offlinePickup();
    server.offline = false;
    server.held.add("m1");
    void sender.retry();
    await flush();
    sender.stop();
    server.release("m1");
    await flush();
    expect(server.effects).toEqual(["m1 arrived"]);
    await app().retry();
    expect(server.effects).toEqual(["m1 arrived", "m1 pickedUp", "m1 cash"]);
  });

  it("LIV-10 another driver's row is neither read nor sent", async () => {
    await offlinePickup();
    resetSenders();
    server.offline = false;
    const before = localStorage.getItem(queueKey("d1"));
    server.requests.length = 0;
    const other = app("d2");
    await other.retry();
    expect(server.requests).toEqual([]);
    expect(localStorage.getItem(queueKey("d1"))).toBe(before);
  });

  it("LIV-10 a session that ended (unavailable) keeps everything", async () => {
    accepted("m1", "m2");
    server.down.add("m1");
    const sender = app();
    send(sender, arrival("m1", 1));
    send(sender, pickup("m1", 2, 48_500));
    sender.queueCash(money("m1"));
    await flush();
    await sender.retry();
    expect(items().map((i) => i.kind)).toEqual(["arrival", "pickup", "cash"]);
    expect(server.effects).toEqual([]);
    expect(problems()).toEqual({});
  });

  it("R304 LIV-10 the delivery not offered reaches the screen that waits", async () => {
    server.notOffered.add("m1");
    const sender = app();
    const got = send(sender, pickup("m1", 1));
    await vi.waitFor(() =>
      expect(got.out).toMatchObject({ kind: "done", due: false, deliveryOffered: false }),
    );
    expect(problems()).toEqual({});
  });

  it("R304 LIV-10 with the cash still to enter it is kept on the finished row, and nowhere else", async () => {
    server.notOffered.add("m1");
    server.offline = true;
    const sender = app();
    const left = new AbortController();
    send(sender, pickup("m1", 1, 48_500), { left: left.signal });
    await flush();
    left.abort();
    server.offline = false;
    await sender.retry();
    expect(loadQueue("d1").finished.m1).toMatchObject({ deliveryOffered: false });
    expect(problems()).toEqual({});
  });

  it.each(["no cash", "cash already entered"])(
    "R304 LIV-10 with %s and no screen it becomes a notice to read",
    async (which) => {
      server.notOffered.add("m1");
      server.offline = true;
      const sender = app();
      const left = new AbortController();
      const cashMillimes = which === "no cash" ? null : 48_500;
      send(sender, pickup("m1", 1, cashMillimes), { left: left.signal });
      await flush();
      left.abort();
      if (which !== "no cash") sender.queueCash(money("m1"));
      server.offline = false;
      await sender.retry();
      expect(problems()).toEqual({
        "m1:#pickup": expect.objectContaining({
          action: "pickup",
          problem: { kind: "notice", reason: "deliveryNotOffered" },
        }),
      });
    },
  );

  it("LIV-10 what has no photo never holds its screen when the phone cannot store it", async () => {
    server.offline = true;
    broken.row = true;
    const sender = app();
    const first = send(sender, arrival("m1", 1));
    const second = send(sender, pickup("m2", 2));
    await vi.waitFor(() => expect(first.out).toMatchObject({ kind: "kept", durable: false }));
    await vi.waitFor(() => expect(second.out).toMatchObject({ kind: "kept", durable: false }));
    expect(sender.getSnapshot().watched.size).toBe(0);
  });

  it("R502 LIV-10 a failed pickup whose photo is neither stored nor sent holds its screen", async () => {
    server.offline = true;
    broken.put = true;
    const sender = app();
    const got = send(sender, pickupFail("m1", 1));
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", durable: false }));
    const out = got.out as Extract<Outcome, { kind: "kept" }>;
    server.offline = false;
    await sender.retry();
    await expect(out.later).resolves.toMatchObject({ kind: "done" });
  });

  it("R402 LIV-10 a code behind an arrival that found no network is told so, not that a delivery goes first", async () => {
    accepted("m1");
    server.offline = true;
    const sender = app();
    const got = send(sender, arrival("m1", 1));
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept" }));
    const typed = send(sender, code("m1", "p1", 2, "expired"));
    await vi.waitFor(() => expect(typed.out).toEqual({ kind: "cannotCheck" }));
  });

  it("LIV-10 damaged rows of the new kinds read as missing", () => {
    const base = { missionId: "m1", trackingCode: "FG-X", queuedAt: NOW };
    const event = { eventId: "e", occurredAt: NOW };
    const good = [
      { ...base, kind: "arrival", event },
      { ...base, kind: "pickup", event: { ...event, barcodes: ["a"] }, cashMillimes: null },
      {
        ...base,
        kind: "pickupFailure",
        failure: { ...event, reasonCode: "other", reasonNote: "n", photoId: "k" },
        photos: [],
      },
    ];
    const bad = [
      { ...base, kind: "arrival", event: { eventId: "e" } },
      { ...base, kind: "pickup", event, cashMillimes: null },
      { ...base, kind: "pickup", event: { ...event, barcodes: [1] }, cashMillimes: null },
      { ...base, kind: "pickup", event: { ...event, barcodes: ["a"] }, cashMillimes: 1.5 },
      { ...base, kind: "pickup", event: { ...event, barcodes: ["a"] } },
      { ...base, kind: "pickupFailure", failure: { ...event, reasonCode: "x" }, photos: [] },
      { ...base, kind: "pickupFailure", failure: { ...event, reasonCode: "x", photoId: "k" } },
    ];
    localStorage.setItem(queueKey("d1"), JSON.stringify({ items: [...good, ...bad] }));
    expect(items()).toEqual(good);
  });
});

describe("R402 #582 every action is dated in the server's time, whatever the phone's clock says", () => {
  const DAY = 86_400;
  /** A phone whose clock is `skew` seconds out, with one page open that has heard the server. */
  function phone(skew: number) {
    const p = { real: 0, skew, slept: 0 };
    const clock = createDriverClock({
      phoneNow: () => Date.parse(at(p.real + p.skew)),
      elapsed: () => (p.real - p.slept) * 1000,
    });
    const hear = () => clock.observe(at(server.now));
    server.heard = hear;
    server.state.set("m1", "accepted");
    server.acceptedAt.set("m1", 0);
    server.finishedAfter.set("m1", 1);
    const sender = new DeliverySender("d1", clock);
    sender.start({
      noteServerTime: () => {},
      refresh: async () => {
        if (!server.offline) hear();
      },
    });
    const pass = (seconds: number) => {
      p.real += seconds;
      server.now = p.real;
    };
    pass(10);
    hear();
    /** As the screens do: the press is dated by the clock. */
    const press = <T extends Made>(made: T): T => {
      const time = clock.press();
      const a = made.action;
      if (a.kind === "proof") Object.assign(a.request, { occurredAt: time, clientSentAt: time });
      else if (a.kind === "failure" || a.kind === "pickupFailure") a.failure.occurredAt = time;
      else a.event.occurredAt = time;
      return made;
    };
    const go = async (made: Made) => {
      send(sender, press(made));
      await flush();
    };
    const back = async () => {
      server.offline = false;
      await sender.retry();
      await flush();
    };
    return { p, clock, sender, pass, go, back };
  }
  const problems = () => loadQueue("d1").problems;
  const proofs = () =>
    port.submitProof.mock.calls.map((c) => c[2] as { eventId: string; occurredAt: string });
  const secondsOf = (iso: string) => (Date.parse(iso) - Date.parse(NOW)) / 1000;

  it("a fast clock put right without network between the arrival and the proof: both pass, and the cash", async () => {
    const { p, sender, pass, go, back } = phone(600);
    server.offline = true;
    await go(arrival("m1", 0));
    pass(60);
    p.skew = 0;
    await go(photo("m1", "p1", 0));
    sender.queueCash(money("m1"));
    pass(3600);
    await back();
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1", "m1 cash"]);
    expect(problems()).toEqual({});
    expect(items()).toEqual([]);
  });

  it("a slow clock: an arrival kept alone passes, then the proof", async () => {
    const { pass, go, back } = phone(-600);
    server.offline = true;
    await go(arrival("m1", 0));
    pass(300);
    await back();
    pass(60);
    await go(photo("m1", "p1", 0));
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
    expect(problems()).toEqual({});
  });

  it.each([600, -600])("online with a clock %i s out, a photo and a code pass", async (skew) => {
    const { pass, go } = phone(skew);
    server.finishedAfter.set("m1", 2);
    await go(arrival("m1", 0));
    pass(60);
    await go(photo("m1", "p1", 0));
    pass(60);
    await go(code("m1", "p2", 0));
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1", "m1 code p2"]);
    expect(problems()).toEqual({});
  });

  it("a clock set forward a week without network: the proof leaves with the server's time, never later", async () => {
    const { p, pass, go, back } = phone(0);
    await go(arrival("m1", 0));
    server.offline = true;
    p.skew = 7 * DAY;
    pass(60);
    await go(photo("m1", "p1", 0));
    expect(
      secondsOf((items()[0] as { request: { occurredAt: string } }).request.occurredAt),
    ).toBeGreaterThan(DAY);
    pass(3600);
    await back();
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
    expect(secondsOf(proofs().at(-1)!.occurredAt)).toBeLessThanOrEqual(p.real + 5 * 60);
    expect(problems()).toEqual({});
  });

  it("a proof two weeks old keeps its own date: the server judges it", async () => {
    const { pass, go, back } = phone(0);
    await go(arrival("m1", 0));
    server.offline = true;
    pass(60);
    await go(photo("m1", "p1", 0));
    const pressed = (items()[0] as { request: { occurredAt: string } }).request.occurredAt;
    pass(14 * DAY);
    await back();
    expect(proofs().at(-1)!.occurredAt).toBe(pressed);
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
  });

  it("a proof whose answer was lost leaves again with the same id and time, after the clock was changed too", async () => {
    const { p, sender, pass, go } = phone(0);
    await go(arrival("m1", 0));
    const take = port.submitProof.getMockImplementation()!;
    port.submitProof.mockImplementationOnce(async (...args: unknown[]) => {
      await take(...args);
      return { ok: false, reason: "offline", serverNow: NOW };
    });
    await go(photo("m1", "p1", 0));
    p.skew = 7 * DAY;
    pass(120);
    await sender.retry();
    const [first, second] = proofs();
    expect(second).toMatchObject({ eventId: first!.eventId, occurredAt: first!.occurredAt });
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
    expect(problems()).toEqual({});
  });

  it.each([200, 245, 270, 285, 295, 600])(
    "a clock set %i s forward without network, then a lost answer: the time sent first is sent again, and the cash passes",
    async (jump) => {
      const { p, sender, pass, go, back } = phone(0);
      await go(arrival("m1", 0));
      server.offline = true;
      p.skew = jump;
      pass(10);
      await go(photo("m1", "p1", 0));
      sender.queueCash(money("m1"));
      server.lost.add("m1");
      await back();
      expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
      pass(5);
      await sender.retry();
      await flush();
      expect(new Set(proofs().map((r) => r.occurredAt)).size).toBe(1);
      expect(server.effects).toEqual(["m1 arrived", "m1 photo p1", "m1 cash"]);
      expect(problems()).toEqual({});
      expect(loadQueue("d1").refused).toEqual({});
    },
  );

  it.each([
    ["the server's answer is no use", "unavailable", "unavailable"],
    ["the answer is lost and the phone cannot check it", "offline", "cannotCheck"],
  ] as const)(
    "a code dated again, %s: its screen sends the same event again, with the time it left with, and the cash is asked",
    async (_name, reason, first) => {
      const { p, sender, pass } = phone(0);
      server.state.set("m1", "arrived");
      p.skew = 600;
      pass(60);
      const made = code("m1", "p1", p.real + p.skew, "none");
      const mission = { parcelIds: ["p1"], cashMillimes: 48_500, someFailed: false };
      const take = port.submitProof.getMockImplementation()!;
      port.submitProof.mockImplementationOnce(async (...args: unknown[]) => {
        await take(...args);
        return { ok: false, reason, serverNow: NOW };
      });
      const one = send(sender, made, { mission });
      await vi.waitFor(() => expect(one.out).toMatchObject({ kind: first }));
      pass(5);
      const two = send(sender, made, { mission });
      await vi.waitFor(() => expect(two.out).toMatchObject({ kind: "done", due: true }));
      const [sentFirst, sentThen] = proofs();
      // Dated again once, before it left.
      expect(secondsOf(sentFirst!.occurredAt)).toBeLessThan(p.real + 5 * 60);
      expect(sentThen!.occurredAt).toBe(sentFirst!.occurredAt);
      expect(server.effects).toEqual(["m1 code p1"]);
      expect(problems()).toEqual({});
    },
  );

  it("the phone sleeps while the photo is uploaded, its answer read ten minutes later: the server is asked before the proof leaves", async () => {
    const { p, clock, pass, go } = phone(0);
    await go(arrival("m1", 0));
    const take = port.uploadPhoto.getMockImplementation()!;
    port.uploadPhoto.mockImplementationOnce(async (...args: unknown[]) => {
      const heard = clock.asking();
      server.heard = () => {};
      const answer = await take(...args);
      const header = at(server.now);
      p.slept = 600;
      pass(600);
      heard(header);
      return answer;
    });
    await go(photo("m1", "p1", 0));
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
    expect(problems()).toEqual({});
  });

  it("the server not heard since the clock moved, and not to be read: no event is sent", async () => {
    const { p, sender, pass, go } = phone(0);
    await go(arrival("m1", 0));
    server.offline = true;
    pass(60);
    p.skew = -3600;
    server.requests.length = 0;
    await go(photo("m1", "p1", 0));
    await sender.retry();
    // The photo may leave: it carries no time.
    expect(server.requests.filter((r) => !r.includes("upload"))).toEqual([]);
    expect(items()).toHaveLength(1);
  });

  it("an arrival dated again stays before the proof behind it, when that one is sent later and as it is", async () => {
    const { p, pass, go, back } = phone(0);
    server.offline = true;
    // Set forward four and a half minutes: ahead of what is sent, under the floor that is brought back.
    p.skew = 270;
    pass(60);
    await go(arrival("m1", 0));
    await go(photo("m1", "p1", 0));
    // The arrival takes a minute to be answered: by then the proof is not ahead any more, and keeps its date.
    const take = port.arrived.getMockImplementation()!;
    port.arrived.mockImplementationOnce(async (...args: unknown[]) => {
      const answer = await take(...args);
      pass(60);
      return answer;
    });
    await back();
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
    expect(problems()).toEqual({});
  });

  it("an arrival dated ahead takes the time of a proof pressed once the server set the clock back", async () => {
    const { p, clock, pass, go, back } = phone(0);
    server.offline = true;
    p.skew = DAY;
    pass(60);
    await go(arrival("m1", 0));
    // Heard, with nothing sent yet.
    pass(60);
    clock.observe(at(server.now));
    await go(photo("m1", "p1", 0));
    const [first, then] = items() as unknown as [
      { event: { occurredAt: string } },
      { request: { occurredAt: string } },
    ];
    expect(first.event.occurredAt).toBe(then.request.occurredAt);
    await back();
    expect(server.effects).toEqual(["m1 arrived", "m1 photo p1"]);
    expect(problems()).toEqual({});
  });
});

describe("LIV-08 LIV-10 cash of a delivery with a failed parcel", () => {
  const mission = { parcelIds: ["p1", "p2"], cashMillimes: 48_500, someFailed: false };
  const row = (sender: DeliverySender) => sender.getSnapshot().state.finished.m1;
  beforeEach(() => void server.finishedAfter.set("m1", 2));

  async function handOver(sender: DeliverySender) {
    const got = send(sender, photo("m1", "p1", 1), { mission });
    await vi.waitFor(() => expect(got.out).not.toBeNull());
  }

  it("LIV-08 the failure of the last parcel, one handed over: the row is written and AL12 is due", async () => {
    const sender = app();
    await handOver(sender);
    const got = send(sender, failure("m1", ["p2"], 2), { mission });
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "done", due: true }));
    expect(row(sender)).toEqual({
      trackingCode: "FG-X",
      at: at(2),
      cashMillimes: 48_500,
      kind: "delivery",
      cashEntered: false,
      failed: "last",
    });
    expect(items()).toEqual([]);
    // Kept in the row: a reload still asks.
    expect(loadQueue("d1").finished.m1).toMatchObject({ failed: "last", cashEntered: false });
  });

  it("LIV-08 every parcel failed: nothing was handed over, no row", async () => {
    const sender = app();
    const got = send(sender, failure("m1", ["p1", "p2"], 1), { mission });
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "done", due: false }));
    expect(row(sender)).toBeUndefined();
  });

  it("LIV-08 a mission without cash: no row", async () => {
    server.cash.set("m1", null);
    const sender = app();
    await handOver(sender);
    const got = send(sender, failure("m1", ["p2"], 2), { mission });
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "done", due: false }));
    expect(row(sender)).toBeUndefined();
  });

  it("LIV-10 a last failure only kept writes no row; sent later with no screen, the row asks", async () => {
    const sender = app();
    await handOver(sender);
    server.offline = true;
    const got = send(sender, failure("m1", ["p2"], 2), { mission });
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", last: true, due: false }));
    expect(row(sender)).toBeUndefined();
    resetSenders();
    server.offline = false;
    const after = app();
    await after.retry();
    expect(row(after)).toMatchObject({ failed: "last", cashMillimes: 48_500, cashEntered: false });
  });

  it("LIV-08 the proof that ends the mission after a failure marks the row", async () => {
    const sender = app();
    const failed = send(sender, failure("m1", ["p2"], 1), { mission });
    await vi.waitFor(() => expect(failed.out).not.toBeNull());
    await handOver(sender);
    expect(row(sender)).toMatchObject({ failed: "some", cashEntered: false });
  });

  it("LIV-08 known from the mission only (after a reload): the queued proof keeps it for a send with no screen", async () => {
    server.finishedAfter.set("m1", 1);
    server.offline = true;
    const sender = app();
    send(sender, photo("m1", "p1", 1), {
      mission: { parcelIds: ["p1"], cashMillimes: 48_500, someFailed: true },
    });
    expect(items()[0]).toMatchObject({ someFailed: true });
    // The photo is on the phone before the app goes.
    await flush();
    resetSenders();
    server.offline = false;
    const after = app();
    await vi.waitFor(async () => {
      await after.retry();
      expect(row(after)).toMatchObject({ failed: "some" });
    });
  });

  it("LIV-10 a kept last proof behind a kept failure: the row is marked", async () => {
    server.offline = true;
    const sender = app();
    const failed = send(sender, failure("m1", ["p2"], 1), { mission });
    await vi.waitFor(() => expect(failed.out).not.toBeNull());
    const got = send(sender, photo("m1", "p1", 2), { mission });
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", due: true }));
    expect(row(sender)).toMatchObject({ failed: "some" });
  });

  it("LIV-08 'nothing to enter' is not believed while an action of the mission waits", async () => {
    server.offline = true;
    const sender = app();
    const failed = send(sender, failure("m1", ["p2"], 1), { mission });
    await vi.waitFor(() => expect(failed.out).not.toBeNull());
    const got = send(sender, photo("m1", "p1", 2), { mission });
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", due: true }));
    sender.noCash("m1");
    expect(row(sender)).toMatchObject({ cashEntered: false });
  });

  it("LIV-08 a row whose cash is entered stays as it is", async () => {
    const sender = app();
    await handOver(sender);
    sender.finish("m1", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 });
    sender.noCash("m1");
    const got = send(sender, failure("m1", ["p2"], 2), { mission });
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "done", due: false }));
    expect(row(sender)).toMatchObject({ cashEntered: true });
    expect(row(sender)).not.toHaveProperty("failed");
    expect(items()).toEqual([]);
  });
});

describe("LIV-10 one sender per driver", () => {
  it("R402 order is kept inside a mission, by press, even when the first one's position takes long", async () => {
    const sender = app();
    let here: (v: null) => void = () => {};
    server.offline = false;
    send(sender, photo("m1", "p1", 1), { position: new Promise((r) => (here = r)) });
    send(sender, code("m1", "p2", 2));
    send(sender, failure("m1", ["p3"], 3));
    send(sender, photo("m1", "p4", 4));
    await flush();
    expect(server.requests).toEqual([]);
    here(null);
    await vi.waitFor(() => expect(items()).toEqual([]));
    expect(server.effects).toEqual(["m1 photo p1", "m1 code p2", "m1 failure p3", "m1 photo p4"]);
  });

  it.each(["slow", "failing"])(
    "LIV-10 another mission is not held by a %s upload: its code is answered at once",
    async (how) => {
      const sender = app();
      if (how === "slow") server.held.add("m1");
      else server.down.add("m1");
      const first = send(sender, photo("m1", "p1", 1));
      const second = send(sender, code("m2", "p2", 2));
      await vi.waitFor(() => expect(second.out).toMatchObject({ kind: "done" }));
      expect(server.effects).toEqual(["m2 code p2"]);
      if (how === "slow") expect(first.out).toBeNull();
      else expect(first.out).toMatchObject({ kind: "kept" });
    },
  );

  it("R402 the cash of a mission goes after its last proof, with both screens left", async () => {
    const sender = app();
    server.finishedAfter.set("m1", 2);
    server.held.add("m1");
    const left = new AbortController();
    send(sender, photo("m1", "p1", 1), { left: left.signal });
    send(sender, photo("m1", "p2", 2), { left: left.signal });
    left.abort();
    sender.queueCash(money("m1"));
    await flush();
    server.release("m1");
    await vi.waitFor(() => expect(items()).toEqual([]));
    expect(server.effects).toEqual(["m1 photo p1", "m1 photo p2", "m1 cash"]);
  });

  it("R402 cash queued before a proof of its mission still goes last", async () => {
    server.offline = true;
    const sender = app();
    server.finishedAfter.set("m1", 1);
    sender.queueCash(money("m1"));
    send(sender, photo("m1", "p1", 1));
    await flush();
    server.offline = false;
    await sender.retry();
    expect(server.effects).toEqual(["m1 photo p1", "m1 cash"]);
  });

  it("T27 cash behind a proof refused for good goes to the refused list and is not sent", async () => {
    server.offline = true;
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    sender.queueCash(money("m1"));
    await flush();
    server.offline = false;
    port.submitProof.mockResolvedValue({ ok: false, reason: "parcelState", serverNow: NOW });
    await sender.retry();
    expect(cash.enterMissionCash).not.toHaveBeenCalled();
    expect(sender.getSnapshot().state.refused.m1).toMatchObject({ reason: "notFinished" });
    expect(items()).toEqual([]);
  });

  it("LIV-10 a photo refused for good does not block the rest", async () => {
    server.offline = true;
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    send(sender, photo("m1", "p2", 2));
    await flush();
    server.offline = false;
    port.uploadPhoto.mockResolvedValueOnce({ ok: false, reason: "photoRefused" });
    await sender.retry();
    expect(server.effects).toEqual(["m1 photo p2"]);
    expect(sender.getSnapshot().state.problems["m1:p1"]?.problem).toEqual({
      kind: "photo",
      reason: "refused",
    });
    expect(items()).toEqual([]);
  });

  it("LIV-10 a photo too slow to upload does not block the other missions, and is stuck after 5 tries", async () => {
    server.slow.add("m1");
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    send(sender, photo("m2", "p2", 2));
    await vi.waitFor(() => expect(server.effects).toEqual(["m2 photo p2"]));
    await flush();
    for (let i = 0; i < STUCK_TRIES; i += 1) await sender.retry();
    expect(items().map((i) => i.missionId)).toEqual(["m1"]);
    expect(sender.isStuck(sender.getSnapshot().state.items[0]!)).toBe(true);
    send(sender, photo("m3", "p3", 3));
    await vi.waitFor(() => expect(server.effects).toEqual(["m2 photo p2", "m3 photo p3"]));
  });

  it("LIV-10 a phone with no network never makes an item stuck", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    server.offline = true;
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    await flush();
    for (let i = 0; i < STUCK_TRIES; i += 1) await sender.retry();
    expect(sender.isStuck(sender.getSnapshot().state.items[0]!)).toBe(false);
  });

  it("LIV-10 the mission tried longest ago goes first", async () => {
    server.offline = true;
    const sender = app();
    send(sender, photo("m2", "p2", 2));
    await flush();
    send(sender, photo("m1", "p1", 1));
    await flush();
    server.requests.length = 0;
    await sender.retry();
    expect(server.requests.map((r) => r.split(" ")[0])).toEqual(["m2", "m1"]);
  });

  it("LIV-10 every mission is tried once per run, whatever the answer of another", async () => {
    server.offline = true;
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    send(sender, photo("m2", "p2", 2));
    await flush();
    server.requests.length = 0;
    await sender.retry();
    expect(server.requests).toHaveLength(2);
  });

  it("LIV-10 a clock set back does not hold an item still marked saving", async () => {
    const made = photo("m1", "p1", 1);
    const stored = {
      ...made.action,
      photos: [{ key: "k", file: "f", bytes: 1, photoId: "ph" }],
      queuedAt: new Date(Date.now() + 86_400_000).toISOString(),
      saving: true,
    };
    localStorage.setItem(queueKey("d1"), JSON.stringify({ items: [stored] }));
    await app().retry();
    expect(server.effects).toEqual(["m1 photo p1"]);
  });

  it("LIV-10 15 s while the images are still being stored: the answer waits for the store", async () => {
    vi.useFakeTimers();
    broken.hang = true;
    server.offline = true;
    const sender = app();
    const made = photo("m1", "p1", 1);
    const second = { key: "k2", file: "f2", bytes: 1, photoId: null };
    (made.action as { photos: unknown[] }).photos.push(second);
    made.options.files!.push({ id: "f2", blob: new Blob(["y"]) });
    const got = send(sender, made);
    await vi.advanceTimersByTimeAsync(DRAIN_CAP_MS);
    expect(got.out).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", durable: false }));
  });

  it.each(["verified", "refused"])(
    "LIV-10 kept but not stored, the screen still there, then %s: the screen is told",
    async (how) => {
      broken.put = true;
      server.offline = true;
      const sender = app();
      const got = send(sender, photo("m1", "p1", 1), {
        left: new AbortController().signal,
        mission: { parcelIds: ["p1"], cashMillimes: 48_500, someFailed: false },
      });
      await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", durable: false }));
      const { later } = got.out as { later: Promise<Outcome> };
      server.offline = false;
      server.finishedAfter.set("m1", 1);
      if (how === "refused")
        port.submitProof.mockResolvedValueOnce({
          ok: false,
          reason: "invalidTime",
          serverNow: NOW,
        });
      // A run without an answer in between tells the screen nothing new.
      await sender.retry();
      if (how === "refused") {
        expect(await later).toMatchObject({ kind: "refused", reason: "invalidTime" });
        expect(sender.getSnapshot().state.problems).toEqual({});
      } else {
        expect(await later).toMatchObject({ kind: "done", due: true });
        expect(sender.getSnapshot().state.finished.m1).toMatchObject({
          cashMillimes: 48_500,
          cashEntered: false,
        });
      }
    },
  );

  it("LIV-10 a code checked on the phone while another tab sends it: gone, and nothing is counted", async () => {
    server.offline = true;
    const sender = app();
    const made = code("m1", "p1", 1);
    let answer: (r: { result: "wrong" }) => void = () => {};
    made.run.mockImplementation(() => new Promise((r) => (answer = r)));
    const got = send(sender, made);
    await vi.waitFor(() => expect(made.run).toHaveBeenCalled());
    localStorage.setItem(queueKey("d1"), JSON.stringify({ items: [] }));
    answer({ result: "wrong" });
    await vi.waitFor(() => expect(got.out).toEqual({ kind: "gone" }));
    expect(sender.getSnapshot().state.wrong).toEqual({});
    expect(sender.getSnapshot().state.problems).toEqual({});
  });

  it.each(["a storage event", "the end of a run"])(
    "LIV-10 waited for, then removed by another tab, seen at %s: gone",
    async (how) => {
      server.offline = true;
      const sender = app();
      send(sender, photo("m1", "p1", 1));
      await flush();
      const id = idOfFirst(sender);
      server.offline = false;
      server.held.add("m1");
      if (how === "the end of a run")
        vi.stubGlobal("navigator", {
          onLine: true,
          locks: { request: async (_n: string, _o: unknown, w: (l: null) => unknown) => w(null) },
        });
      let out: Outcome | null = null;
      void sender.wait(id).then((o) => (out = o));
      if (how === "a storage event")
        await vi.waitFor(() => expect(server.requests).toHaveLength(2));
      localStorage.setItem(queueKey("d1"), JSON.stringify({ items: [] }));
      if (how === "a storage event")
        window.dispatchEvent(new StorageEvent("storage", { key: queueKey("d1") }));
      await vi.waitFor(() => expect(out).toEqual({ kind: "gone" }));
    },
  );

  it.each(["upload", "event", "removal"])(
    "LIV-10 killed between the %s and its answer: sent again with the same keys, with one effect",
    async (step) => {
      const first = app();
      const upload = port.uploadPhoto.getMockImplementation()!;
      const event = port.submitProof.getMockImplementation()!;
      // The server does its part, the phone never hears of it.
      if (step === "upload")
        port.uploadPhoto.mockImplementationOnce(async (...a: unknown[]) => {
          await upload(...a);
          return new Promise(() => {});
        });
      if (step === "event")
        port.submitProof.mockImplementationOnce(async (...a: unknown[]) => {
          await event(...a);
          return new Promise(() => {});
        });
      // The answer arrives but the row cannot be written to take the item out.
      if (step === "removal")
        port.submitProof.mockImplementationOnce(async (...a: unknown[]) => {
          broken.row = true;
          return event(...a);
        });
      send(first, photo("m1", "p1", 1));
      await flush();
      expect(items()).toHaveLength(1);
      broken.row = false;
      // A new app on the same storage: the old one is gone, not stopped.
      const second = new DeliverySender("d1");
      second.start(deps);
      await second.retry();
      expect(items()).toEqual([]);
      expect(server.effects).toEqual(["m1 photo p1"]);
    },
  );

  it("LIV-10 an answer lost on the way is asked again, with one effect", async () => {
    const event = port.submitProof.getMockImplementation()!;
    port.submitProof.mockImplementationOnce(async (...a: unknown[]) => {
      await event(...a);
      throw new Error("cut");
    });
    const sender = app();
    const got = send(sender, photo("m1", "p1", 1));
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", durable: true }));
    await sender.retry();
    expect(server.effects).toEqual(["m1 photo p1"]);
    expect(items()).toEqual([]);
  });

  it("LIV-10 the action is in the row at the press, and one killed before any answer is sent at the next start", async () => {
    const first = app();
    const made = photo("m1", "p1", 0);
    (made.action as { request: { occurredAt: string } }).request.occurredAt =
      new Date().toISOString();
    void first.submit(made.action, { ...made.options, position: new Promise(() => {}) });
    // Nothing awaited yet.
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({ saving: true });
    await flush();
    expect(server.requests).toEqual([]);
    const second = new DeliverySender("d1");
    second.start(deps);
    await second.retry();
    // Still young: it may be another tab writing it.
    expect(server.requests).toEqual([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    await second.retry();
    expect(server.effects).toEqual(["m1 photo p1"]);
  });

  it("LIV-10 signed out while sending: no new request, no answer to any screen, and the answer lands in that driver's row", async () => {
    server.held.add("m1");
    const sender = app();
    const got = send(sender, photo("m1", "p1", 1));
    const other = send(sender, photo("m1", "p2", 2));
    await vi.waitFor(() => expect(server.requests).toHaveLength(1));
    sender.stop();
    app("d2");
    deps.refresh.mockClear();
    server.release("m1");
    await flush();
    expect(server.requests).toHaveLength(1);
    expect(deps.refresh).not.toHaveBeenCalled();
    expect([got.out, other.out]).toEqual([null, null]);
    expect(items()[0]).toMatchObject({ photos: [{ photoId: expect.stringContaining("id-") }] });
    expect(items("d2")).toEqual([]);
  });

  it("LIV-10 the same driver back while the old request is in the air: one request, no overtaking", async () => {
    server.held.add("m1");
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    await vi.waitFor(() => expect(server.requests).toHaveLength(1));
    sender.stop();
    const back = app();
    send(back, code("m1", "p2", 2));
    void back.retry();
    await flush();
    expect(server.requests).toHaveLength(1);
    server.release("m1");
    await vi.waitFor(() => expect(items()).toEqual([]));
    expect(server.effects).toEqual(["m1 photo p1", "m1 code p2"]);
  });

  it("LIV-10 two tabs: nothing is lost and nothing is sent twice at once", async () => {
    const taken = new Set<string>();
    vi.stubGlobal("navigator", {
      onLine: true,
      locks: {
        request: async (name: string, _o: unknown, work: (lock: unknown) => Promise<unknown>) => {
          if (taken.has(name)) return work(null);
          taken.add(name);
          try {
            return await work({});
          } finally {
            taken.delete(name);
          }
        },
      },
    });
    server.held.add("m1");
    const one = new DeliverySender("d1");
    const two = new DeliverySender("d1");
    one.start(deps);
    two.start(deps);
    send(one, photo("m1", "p1", 1));
    await vi.waitFor(() => expect(server.requests).toHaveLength(1));
    send(two, photo("m2", "p2", 2));
    one.queueCash(money("m3"));
    void two.retry();
    await flush();
    expect(server.requests.filter((r) => r.startsWith("m1"))).toHaveLength(1);
    server.release("m1");
    await vi.waitFor(() => expect(items()).toEqual([]));
    expect(server.effects.filter((e) => e.includes("photo")).sort()).toEqual([
      "m1 photo p1",
      "m2 photo p2",
    ]);
    expect(loadQueue("d1").refused.m3).toBeDefined();
  });

  it.each(["failing", "never answering"])(
    "LIV-10 with a %s photo store the proof is still sent when there is network",
    async (how) => {
      vi.useFakeTimers();
      if (how === "failing") broken.put = true;
      else broken.hang = true;
      const sender = app();
      const got = send(sender, photo("m1", "p1", 1));
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "done" }));
      expect(server.effects).toEqual(["m1 photo p1"]);
    },
  );

  it("LIV-10 a failing photo store and no network: kept, but not durably", async () => {
    broken.put = true;
    server.offline = true;
    const sender = app();
    const got = send(sender, photo("m1", "p1", 1));
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", durable: false }));
    expect(items()).toHaveLength(1);
    // The button: it waits again, and the image kept in memory goes.
    server.offline = false;
    const out = await sender.wait((got.out as { id: string }).id);
    expect(out).toMatchObject({ kind: "done" });
    expect(server.effects).toEqual(["m1 photo p1"]);
  });

  it("LIV-10 behind an action without an answer, a phone that cannot store the next one still says so", async () => {
    server.down.add("m1");
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    await flush();
    vi.useFakeTimers();
    // The store does not answer: known only after its own time limit, long after the run of the mission has stopped.
    broken.hang = true;
    const got = send(sender, photo("m1", "p2", 2));
    await vi.advanceTimersByTimeAsync(1000);
    expect(got.out).toBeNull();
    await vi.advanceTimersByTimeAsync(9000);
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", durable: false }));
  });

  it("LIV-10 a row that cannot be written: not durable, and still sent", async () => {
    broken.row = true;
    server.offline = true;
    const sender = app();
    const got = send(sender, photo("m1", "p1", 1));
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept", durable: false }));
    server.offline = false;
    await sender.retry();
    expect(server.effects).toEqual(["m1 photo p1"]);
  });

  it("R402 a second action on a parcel that already waits is not added", async () => {
    server.offline = true;
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    const again = await sender.submit(failure("m1", ["p1", "p2"], 2).action);
    expect(again).toEqual({ kind: "waiting", parcelIds: ["p1"] });
    expect(items()).toHaveLength(1);
  });

  it("LIV-10 a watched item does not show as waiting until the screen is left", async () => {
    server.held.add("m1");
    const sender = app();
    const left = new AbortController();
    send(sender, photo("m1", "p1", 1), { left: left.signal });
    expect(sender.getSnapshot().watched.size).toBe(1);
    left.abort();
    expect(sender.getSnapshot().watched.size).toBe(0);
  });

  it("LIV-10 after 15 s without an answer the action is kept, and the sending goes on", async () => {
    vi.useFakeTimers();
    server.held.add("m1");
    const sender = app();
    const got = send(sender, photo("m1", "p1", 1));
    await vi.advanceTimersByTimeAsync(DRAIN_CAP_MS - 1);
    expect(got.out).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(got.out).toMatchObject({ kind: "kept", durable: true });
    server.release("m1");
    await vi.waitFor(() => expect(server.effects).toEqual(["m1 photo p1"]));
  });
});

describe("#575 an upload slower than the retry and the screen limit", () => {
  it("#575 LIV-10 is sent once while it is out, and after a cut again with the same key", async () => {
    vi.useFakeTimers();
    const store = port.uploadPhoto.getMockImplementation()!;
    const takes = (ms: number) => new Promise((done) => setTimeout(done, ms));
    // The first try is cut by the adapter at 90 s, the second is stored after 70 s.
    port.uploadPhoto
      .mockImplementationOnce(async () => {
        await takes(90_000);
        return { ok: false, reason: "unavailable", offline: true };
      })
      .mockImplementationOnce(async (...a: unknown[]) => {
        await takes(70_000);
        return store(...a);
      });
    const sender = app();
    const got = send(sender, photo("m1", "p1", 1));
    /** The retry, every `RETRY_MS`, while the request is out. */
    const retriesBeside = async (sent: number) => {
      for (let i = 0; i < 2; i += 1) {
        await vi.advanceTimersByTimeAsync(RETRY_MS);
        void sender.retry();
        await vi.advanceTimersByTimeAsync(0);
        expect(port.uploadPhoto).toHaveBeenCalledTimes(sent);
      }
    };
    await vi.advanceTimersByTimeAsync(DRAIN_CAP_MS);
    expect(got.out).toMatchObject({ kind: "kept", durable: true });
    expect(port.uploadPhoto).toHaveBeenCalledTimes(1);
    await retriesBeside(1);
    await vi.advanceTimersByTimeAsync(90_000 - DRAIN_CAP_MS - 2 * RETRY_MS);
    expect(items()).toHaveLength(1);
    void sender.retry();
    await vi.advanceTimersByTimeAsync(0);
    await retriesBeside(2);
    await vi.advanceTimersByTimeAsync(70_000 - 2 * RETRY_MS);
    await vi.waitFor(() => expect(server.effects).toEqual(["m1 photo p1"]));
    expect(port.uploadPhoto).toHaveBeenCalledTimes(2);
    const keys = port.uploadPhoto.mock.calls.map((c) => c[2]);
    expect(keys[1]).toBe(keys[0]);
  });
});

describe("LIV-10 R402 a code", () => {
  const stored = () => localStorage.getItem(queueKey("d1")) ?? "";

  it("is answered: verified, the item and the code leave", async () => {
    const sender = app();
    const made = code("m1", "p1", 1);
    const got = send(sender, made);
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "done" }));
    expect(made.run).not.toHaveBeenCalled();
    expect(stored()).not.toContain("4821");
  });

  it("is answered wrong: the attempts left, and nothing is stored for the parcel", async () => {
    server.codes.wrong = true;
    const sender = app();
    const got = send(sender, code("m1", "p1", 1));
    await vi.waitFor(() => expect(got.out).toEqual({ kind: "wrong", left: 4 }));
    expect(sender.getSnapshot().state.problems).toEqual({});
    expect(items()).toEqual([]);
  });

  it("is answered agentRequired: locked", async () => {
    port.submitProof.mockResolvedValue({ ok: false, reason: "agentRequired", serverNow: NOW });
    const sender = app();
    const got = send(sender, code("m1", "p1", 1));
    await vi.waitFor(() => expect(got.out).toEqual({ kind: "locked" }));
    expect(sender.getSnapshot().state.locked["m1:p1"]).toBe(true);
  });

  it("is rejected (200) or refused: the screen is told, no problem is stored", async () => {
    port.submitProof.mockResolvedValueOnce({
      ok: true,
      status: "rejected",
      reason: "stateChanged",
      missionStatus: "arrived",
      serverNow: NOW,
    });
    const sender = app();
    const got = send(sender, code("m1", "p1", 1));
    await vi.waitFor(() => expect(got.out).toMatchObject({ stage: "rejected" }));
    port.submitProof.mockResolvedValueOnce({ ok: false, reason: "invalidTime", serverNow: NOW });
    const next = send(sender, code("m1", "p1", 2));
    await vi.waitFor(() => expect(next.out).toMatchObject({ stage: "refusal" }));
    expect(sender.getSnapshot().state.problems).toEqual({});
  });

  it("T16 no network and a match: it stays, checked on the phone, with the same event", async () => {
    server.offline = true;
    const sender = app();
    const made = code("m1", "p1", 1);
    const got = send(sender, made);
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept" }));
    expect(items()[0]).toMatchObject({
      request: {
        eventId: (made.action as { request: { eventId: string } }).request.eventId,
        proof: { checkedOffline: true },
      },
    });
  });

  it.each([
    ["wrong", { kind: "wrong", left: 2 }],
    ["locked", { kind: "locked" }],
    ["none", { kind: "cannotCheck" }],
    ["expired", { kind: "cannotCheck" }],
  ] as const)("T16 no network and the phone says %s: the item leaves", async (result, out) => {
    server.offline = true;
    const sender = app();
    const got = send(sender, code("m1", "p1", 1, result));
    await vi.waitFor(() => expect(got.out).toEqual(out));
    expect(items()).toEqual([]);
    expect(sender.getSnapshot().state.wrong["m1:p1"] ?? 0).toBe(result === "wrong" ? 1 : 0);
  });

  it("T16 the wrong code that reaches the limit locks", async () => {
    server.offline = true;
    const sender = app();
    for (const [i, expected] of [2, 1].entries()) {
      const got = send(sender, code("m1", "p1", i, "wrong"));
      await vi.waitFor(() => expect(got.out).toEqual({ kind: "wrong", left: expected }));
    }
    const got = send(sender, code("m1", "p1", 3, "wrong"));
    await vi.waitFor(() => expect(got.out).toEqual({ kind: "locked" }));
  });

  it("behind an action that got no answer: checked on the phone without a request, and `held` when it cannot be", async () => {
    server.down.add("m1");
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    const match = send(sender, code("m1", "p2", 2));
    await vi.waitFor(() => expect(match.out).toMatchObject({ kind: "kept" }));
    const none = send(sender, code("m1", "p3", 3, "none"));
    await vi.waitFor(() => expect(none.out).toEqual({ kind: "held" }));
    expect(server.requests.some((r) => r.includes("code"))).toBe(false);
  });

  it("15 s behind a slow upload: checked on the phone, then sent in its place", async () => {
    vi.useFakeTimers();
    server.held.add("m1");
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    const got = send(sender, code("m1", "p2", 2));
    await vi.advanceTimersByTimeAsync(DRAIN_CAP_MS);
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept" }));
    server.release("m1");
    await vi.waitFor(() => expect(server.effects).toEqual(["m1 photo p1", "m1 code p2"]));
  });

  it("unavailable with the screen there: it leaves, for a retry with the same code", async () => {
    server.down.add("m1");
    const sender = app();
    const got = send(sender, code("m1", "p1", 1));
    await vi.waitFor(() => expect(got.out).toEqual({ kind: "unavailable" }));
    expect(items()).toEqual([]);
  });

  it("unavailable with the screen gone: it stays and is tried again", async () => {
    server.down.add("m1");
    const sender = app();
    const left = new AbortController();
    send(sender, code("m1", "p1", 1), { left: left.signal });
    left.abort();
    await flush();
    expect(items()).toHaveLength(1);
    server.down.clear();
    await sender.retry();
    expect(server.effects).toEqual(["m1 code p1"]);
  });

  it("unavailable with the screen gone: the phone does not judge it (only no network does, R402)", async () => {
    server.down.add("m1");
    const sender = app();
    const left = new AbortController();
    const made = code("m1", "p1", 1, "wrong");
    send(sender, made, { left: left.signal });
    left.abort();
    await flush();
    expect(made.run).not.toHaveBeenCalled();
    expect(items()[0]).toMatchObject({ request: { proof: { checkedOffline: false } } });
  });

  it.each(["wrong online", "wrong offline"])(
    "screen left and %s: the parcel says why",
    async (how) => {
      server.codes.wrong = true;
      server.offline = how === "wrong offline";
      const sender = app();
      const left = new AbortController();
      send(sender, code("m1", "p1", 1, "wrong"), { left: left.signal });
      left.abort();
      await vi.waitFor(() => expect(items()).toEqual([]));
      expect(sender.getSnapshot().state.problems["m1:p1"]?.problem).toEqual({
        kind: "refusal",
        reason: "codeInvalid",
      });
    },
  );

  it("after a reload an unjudged code stays as it is and is sent when there is network", async () => {
    server.offline = true;
    const sender = app();
    // Killed before any answer: no screen, no check.
    server.held.add("m1");
    send(sender, code("m1", "p1", 1));
    await flush();
    resetSenders();
    server.waiting = [];
    server.held.clear();
    server.offline = false;
    const next = app();
    await next.retry();
    expect(port.submitProof.mock.calls.at(-1)?.[2]).toMatchObject({
      proof: { code: "4821", checkedOffline: false },
    });
    expect(items()).toEqual([]);
  });
});

describe("LIV-08 #490 cash is asked when another tab sends the last proof", () => {
  const mission = { parcelIds: ["p1"], cashMillimes: 48_500, someFailed: false };
  /** The tab of the press ends before any answer; another one finds the row and sends. */
  async function sentElsewhere(end: MissionEnd) {
    server.finishedAfter.set("m1", 1);
    const pressed = new DeliverySender("d1");
    pressed.start(deps);
    send(pressed, photo("m1", "p1", 1), { mission: end });
    pressed.stop();
    await flush();
    expect(server.requests).toEqual([]);
    const other = new DeliverySender("d1");
    other.start(deps);
    return { pressed, other };
  }

  it("LIV-08 the queued proof keeps the mission's cash and the row then says AL12 is still to do", async () => {
    const { pressed, other } = await sentElsewhere(mission);
    expect(items()[0]).toMatchObject({ cashMillimes: 48_500 });
    await other.retry();
    expect(items()).toEqual([]);
    for (const tab of [other, pressed]) {
      tab.start(deps);
      expect(tab.getSnapshot().state.finished.m1).toMatchObject({
        cashMillimes: 48_500,
        cashEntered: false,
      });
    }
  });

  it("LIV-08 a mission without cash asks nothing", async () => {
    const { other } = await sentElsewhere({
      parcelIds: ["p1"],
      cashMillimes: null,
      someFailed: false,
    });
    await other.retry();
    expect(other.getSnapshot().state.finished.m1).toMatchObject({
      cashMillimes: null,
      cashEntered: true,
    });
  });

  it("LIV-08 a row of an older app, without the cash, behaves as before", async () => {
    const { other } = await sentElsewhere(mission);
    const stored = JSON.parse(localStorage.getItem(queueKey("d1"))!) as { items: object[] };
    delete (stored.items[0] as { cashMillimes?: number }).cashMillimes;
    localStorage.setItem(queueKey("d1"), JSON.stringify(stored));
    await other.retry();
    expect(other.getSnapshot().state.finished.m1).toMatchObject({
      cashMillimes: null,
      cashEntered: true,
    });
  });

  it("LIV-08 cash entered already is never asked again", async () => {
    const { other } = await sentElsewhere(mission);
    other.finish("m1", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 });
    other.queueCash(money("m1"));
    await other.retry();
    await vi.waitFor(() => expect(items()).toEqual([]));
    expect(server.effects).toEqual(["m1 photo p1", "m1 cash"]);
    expect(other.getSnapshot().state.finished.m1).toMatchObject({ cashEntered: true });
  });

  it("LIV-10 a damaged cash field reads as a missing item", () => {
    const made = photo("m1", "p1", 1).action;
    const row = { ...made, queuedAt: NOW, cashMillimes: "48500" };
    localStorage.setItem(queueKey("d1"), JSON.stringify({ items: [row] }));
    expect(items()).toEqual([]);
  });
});

describe("LIV-10 #490 the row cannot be written: the driver is told, and the write is tried again", () => {
  const unsaved = (sender: DeliverySender) => sender.getSnapshot().unsaved;

  it("LIV-10 says so while something waits, and heals on a retry once a write works again", async () => {
    server.offline = true;
    const sender = app();
    expect(unsaved(sender)).toBe(false);
    broken.row = true;
    send(sender, photo("m1", "p1", 1));
    await flush();
    expect(unsaved(sender)).toBe(true);
    await sender.retry();
    expect(unsaved(sender)).toBe(true);
    broken.row = false;
    await sender.retry();
    expect(unsaved(sender)).toBe(false);
    // Stored although nothing changed: there is still no network.
    expect(items()).toHaveLength(1);
  });

  it("LIV-10 a cash entry that is not stored is said, until it is sent", async () => {
    server.offline = true;
    server.finishedAfter.set("m1", 0);
    const sender = app();
    broken.row = true;
    sender.queueCash(money("m1"));
    expect(unsaved(sender)).toBe(true);
    server.offline = false;
    await sender.retry();
    await flush();
    expect(server.effects).toEqual(["m1 cash"]);
    expect(unsaved(sender)).toBe(false);
  });

  it("LIV-10 a failed write with nothing left to send says nothing", async () => {
    const sender = app();
    broken.row = true;
    sender.finish("m1", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 });
    expect(unsaved(sender)).toBe(false);
  });

  it("LIV-10 writing again keeps what another tab stored meanwhile", async () => {
    server.offline = true;
    const sender = app();
    sender.finish("m3", { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 });
    broken.row = true;
    send(sender, photo("m1", "p1", 1));
    await flush();
    // Another tab, whose smaller write still went through: its own proof, and the cash of m3 entered.
    broken.row = false;
    const stored = loadQueue("d1", { keepDone: true });
    const theirs = { ...code("m2", "p2", 2).action, queuedAt: NOW };
    saveQueue("d1", {
      ...stored,
      items: [theirs as never],
      finished: { m3: { ...stored.finished.m3!, cashEntered: true } },
    });
    await sender.retry();
    expect(
      items()
        .map((i) => i.missionId)
        .sort(),
    ).toEqual(["m1", "m2"]);
    expect(loadQueue("d1", { keepDone: true }).finished.m3).toMatchObject({ cashEntered: true });
  });

  it("LIV-08 writing again keeps the cash another tab still asks for and the refusals it stored", async () => {
    server.offline = true;
    const sender = app();
    broken.row = true;
    send(sender, photo("m1", "p1", 1));
    await flush();
    broken.row = false;
    const refusal = {
      missionId: "m4",
      trackingCode: "FG-X",
      collectedMillimes: null,
      expectedMillimes: 1_000,
      reason: "notOpen" as const,
      at: NOW,
    };
    saveQueue("d1", {
      ...loadQueue("d1"),
      refused: { m4: refusal },
      finished: {
        m3: {
          trackingCode: "FG-X",
          at: NOW,
          cashMillimes: 48_500,
          kind: "delivery",
          cashEntered: false,
        },
      },
    });
    await sender.retry();
    expect(items()).toHaveLength(1);
    const row = loadQueue("d1", { keepDone: true });
    expect(row.finished.m3).toMatchObject({ cashMillimes: 48_500, cashEntered: false });
    expect(row.refused.m4).toEqual(refusal);
  });

  it("LIV-10 while it cannot write, a tab leaves another tab's proof to that tab: never a false 'photo lost'", async () => {
    server.offline = true;
    const sender = app();
    broken.row = true;
    sender.queueCash(money("m1"));
    broken.row = false;
    const theirs = photo("m2", "p2", 2).action;
    saveQueue("d1", { ...loadQueue("d1"), items: [{ ...theirs, queuedAt: NOW } as never] });
    broken.row = true;
    await sender.retry();
    expect(sender.getSnapshot().state.items.map((i) => i.missionId)).toEqual(["m1"]);
    // That tab sent it: the row is empty and the file gone.
    broken.row = false;
    saveQueue("d1", { ...loadQueue("d1"), items: [] });
    broken.row = true;
    await sender.retry();
    broken.row = false;
    await sender.retry();
    expect(loadQueue("d1").problems).toEqual({});
    expect(items().map((i) => i.missionId)).toEqual(["m1"]);
  });

  it("LIV-10 its own proof sent by another tab meanwhile is dropped, not called lost", async () => {
    server.offline = true;
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    await flush();
    broken.row = true;
    sender.queueCash(money("m2"));
    broken.row = false;
    saveQueue("d1", { ...loadQueue("d1"), items: [] });
    broken.row = true;
    await sender.retry();
    expect(sender.getSnapshot().state.items.map((i) => i.missionId)).toEqual(["m2"]);
    expect(sender.getSnapshot().state.problems).toEqual({});
  });

  it("LIV-10 a row that was cleared says nothing about what waits in memory", async () => {
    server.offline = true;
    const sender = app();
    send(sender, photo("m1", "p1", 1));
    await flush();
    broken.row = true;
    sender.queueCash(money("m2"));
    localStorage.clear();
    broken.row = false;
    await sender.retry();
    expect(
      items()
        .map((i) => i.missionId)
        .sort(),
    ).toEqual(["m1", "m2"]);
  });

  describe("several looks before the write works again", () => {
    /** Another tab writes its row while this one still cannot. */
    const elsewhere = (change: (row: ReturnType<typeof loadQueue>) => object) => {
      broken.row = false;
      const row = loadQueue("d1", { keepDone: true });
      saveQueue("d1", { ...row, ...change(row) });
      broken.row = true;
    };
    const due = (cashEntered: boolean) => ({
      trackingCode: "FG-X",
      at: NOW,
      cashMillimes: 48_500,
      kind: "delivery" as const,
      cashEntered,
    });
    async function stuck(first?: (sender: DeliverySender) => void) {
      server.offline = true;
      const sender = app();
      first?.(sender);
      await flush();
      broken.row = true;
      sender.queueCash(money("m9"));
      return sender;
    }

    it("LIV-08 cash the other tab entered and sent is not asked again", async () => {
      const sender = await stuck();
      elsewhere(() => ({ finished: { m3: due(false) } }));
      await sender.retry();
      elsewhere(() => ({ finished: {} }));
      broken.row = false;
      await sender.retry();
      expect(loadQueue("d1", { keepDone: true }).finished.m3).toBeUndefined();
    });

    it("LIV-08 cash that is due again in the other tab is asked", async () => {
      const sender = await stuck();
      elsewhere(() => ({ finished: { m3: due(true) } }));
      await sender.retry();
      elsewhere(() => ({ finished: { m3: due(false) } }));
      broken.row = false;
      await sender.retry();
      expect(loadQueue("d1", { keepDone: true }).finished.m3).toMatchObject({ cashEntered: false });
    });

    it("LIV-10 photos the other tab uploads one after the other are never called lost", async () => {
      const { action, options } = photo("m1", "p1", 1);
      const first = (action as { photos: { key: string; file: string }[] }).photos[0]!;
      const two = {
        ...action,
        photos: [
          { ...first, photoId: null },
          { ...first, key: "k-second", file: "f-second", photoId: null },
        ],
      } as PendingAction;
      const image = options.files![0]!;
      // Pressed in the other tab: this one has the images only from the store.
      const sender = await stuck(() => {
        const pressed = new DeliverySender("d1");
        pressed.start(deps);
        void pressed.submit(two, {
          ...options,
          files: [image, { ...image, id: "f-second" }],
        });
      });
      const uploaded = (count: number) =>
        elsewhere((row) => ({
          items: row.items.map((i) => ({
            ...i,
            photos: (i as { photos: object[] }).photos.map((p, n) =>
              n < count ? { ...p, photoId: `id-${n}` } : p,
            ),
          })),
        }));
      uploaded(1);
      await sender.retry();
      uploaded(2);
      files.clear();
      await sender.retry();
      broken.row = false;
      await sender.retry();
      const row = loadQueue("d1");
      expect(row.problems).toEqual({});
      expect(row.items.find((i) => i.missionId === "m1")).toMatchObject({
        photos: [{ photoId: "id-0" }, { photoId: "id-1" }],
      });
    });

    it("LIV-10 what the other tab delivers during a run of this one is not tried again", async () => {
      const sender = await stuck((tab) => void send(tab, photo("m1", "p1", 1)));
      server.offline = false;
      server.finishedAfter.set("m9", 0);
      server.held.add("m9");
      const run = sender.retry();
      await flush();
      elsewhere(() => ({ items: [] }));
      const before = server.effects.length;
      server.release("m9");
      await run;
      expect(sender.getSnapshot().state.problems).toEqual({});
      expect(server.effects.slice(before)).not.toContain("m1 photo p1");
    });

    it("LIV-10 a damaged row says nothing about what waits in memory", async () => {
      const sender = await stuck((tab) => void send(tab, photo("m1", "p1", 1)));
      localStorage.setItem(queueKey("d1"), "{broken");
      broken.row = false;
      await sender.retry();
      expect(
        items()
          .map((i) => i.missionId)
          .sort(),
      ).toEqual(["m1", "m9"]);
    });

    it("LIV-08 cash typed here waits behind the proof that the other tab still holds", async () => {
      server.finishedAfter.set("m1", 1);
      const sender = await stuck();
      broken.row = false;
      const other = new DeliverySender("d1");
      other.start(deps);
      send(other, photo("m1", "p1", 1), {
        mission: { parcelIds: ["p1"], cashMillimes: 48_500, someFailed: false },
      });
      await flush();
      broken.row = true;
      server.offline = false;
      sender.queueCash({ ...money("m1"), collectedMillimes: 40_000, reason: "paidLess" });
      await flush();
      expect(server.requests).not.toContain("m1 cash");
      broken.row = false;
      await other.retry();
      await sender.retry();
      await flush();
      expect(server.effects).toEqual(["m1 photo p1", "m1 cash"]);
      expect(loadQueue("d1").refused.m1).toBeUndefined();
    });

    it("LIV-10 a press while the write works again sees what the other tab holds", async () => {
      const sender = await stuck();
      broken.row = false;
      const other = new DeliverySender("d1");
      other.start(deps);
      other.queueCash(money("m1"));
      send(other, photo("m2", "p2", 1));
      sender.queueCash({ ...money("m1"), collectedMillimes: 40_000, reason: "paidLess" });
      const second = send(sender, photo("m2", "p2", 2));
      await flush();
      expect(second.out).toMatchObject({ kind: "waiting", parcelIds: ["p2"] });
      expect(items().filter((i) => i.missionId === "m1")).toHaveLength(1);
      expect(items().filter((i) => i.missionId === "m2")).toHaveLength(1);
    });

    it("LIV-08 one cash entry per mission after both tabs typed one", async () => {
      const sender = await stuck();
      elsewhere(() => ({
        items: [
          {
            kind: "cash",
            missionId: "m9",
            trackingCode: "FG-X",
            idempotencyKey: "other",
            collectedMillimes: null,
            expectedMillimes: 1_000,
            queuedAt: NOW,
          },
        ],
      }));
      broken.row = false;
      await sender.retry();
      expect(items()).toHaveLength(1);
    });
  });

  it("LIV-08 cash due again after a refusal is asked, whatever this tab stored before", () => {
    const sender = app();
    const done = { trackingCode: "FG-X", at: NOW, cashMillimes: 48_500 };
    server.offline = true;
    sender.finish("m1", done);
    sender.queueCash(money("m1"));
    expect(loadQueue("d1", { keepDone: true }).finished.m1).toMatchObject({ cashEntered: true });
    broken.row = true;
    // What `refused` and then `verified` do to this row, while no write works.
    const update = (sender as unknown as { update(c: (s: object) => object): boolean }).update.bind(
      sender,
    );
    update((s) => ({ ...s, items: [], finished: {} }));
    sender.finish("m1", done);
    update((s) => s);
    expect(sender.getSnapshot().state.finished.m1).toMatchObject({ cashEntered: false });
  });
});

describe("LIV-10 #490 two tabs and a full photo store: the tab holding the image is not overtaken", () => {
  /** Web Locks as far as the sender uses them; `close` is what the browser does when the tab that holds locks goes away. */
  function webLocks() {
    const taken = new Set<string>();
    vi.stubGlobal("navigator", {
      onLine: true,
      locks: {
        request: async (name: string, ...rest: unknown[]) => {
          const work = rest.at(-1) as (lock: unknown) => Promise<unknown>;
          if (taken.has(name)) return work(null);
          taken.add(name);
          try {
            return await work({});
          } finally {
            taken.delete(name);
          }
        },
        query: async () => ({ held: [...taken].map((name) => ({ name })) }),
      },
    });
    return {
      photos: () => [...taken].filter((name) => name.startsWith("fg.driver.photo.")),
      close: () => taken.clear(),
    };
  }
  async function keptInMemory() {
    const locks = webLocks();
    broken.put = true;
    server.offline = true;
    const holder = new DeliverySender("d1");
    holder.start(deps);
    const got = send(holder, photo("m1", "p1", 1));
    await vi.waitFor(() => expect(got.out).toMatchObject({ kind: "kept" }));
    server.offline = false;
    server.requests.length = 0;
    const other = new DeliverySender("d1");
    other.start(deps);
    return { locks, holder, other };
  }

  it("LIV-10 the second tab drops nothing and counts no try; the holder then sends and lets the lock go", async () => {
    const { locks, holder, other } = await keptInMemory();
    expect(locks.photos()).toHaveLength(1);
    for (let i = 0; i < STUCK_TRIES; i += 1) await other.retry();
    expect(server.requests).toEqual([]);
    expect(items()).toHaveLength(1);
    expect(loadQueue("d1").problems).toEqual({});
    expect(other.isStuck(items()[0]!)).toBe(false);
    await holder.retry();
    expect(server.effects).toEqual(["m1 photo p1"]);
    await flush();
    expect(locks.photos()).toEqual([]);
  });

  it("LIV-10 once the holding tab is gone the image is lost, and said so", async () => {
    const { locks, holder, other } = await keptInMemory();
    holder.stop();
    locks.close();
    await other.retry();
    expect(items()).toEqual([]);
    expect(Object.values(loadQueue("d1").problems)[0]!.problem).toEqual({
      kind: "photo",
      reason: "lost",
    });
  });

  it("LIV-10 the same tab after a stop and a start does not wait on itself", async () => {
    const { holder } = await keptInMemory();
    holder.stop();
    holder.start(deps);
    await holder.retry();
    expect(server.effects).toEqual(["m1 photo p1"]);
  });
});

/**
 * #490: random runs of two tabs on one row, each unable to write now and then, with Web Locks and storage events. After the storage and
 * the network are back, every action had exactly one effect and every cash was asked once. The seeds are fixed: a failure names its own.
 */
describe("LIV-08 LIV-10 #490 two tabs and a storage that fails at random", () => {
  /** Numbers in [0, 1) from a seed (mulberry32). */
  function random(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
  }
  function queuedLocks() {
    const held = new Set<string>();
    const queue = new Map<string, (() => void)[]>();
    type Work = (lock: { name: string } | null) => Promise<unknown>;
    return {
      request: async (name: string, ...rest: unknown[]) => {
        const work = rest.at(-1) as Work;
        const { ifAvailable = false } =
          rest.length > 1 ? (rest[0] as { ifAvailable?: boolean }) : {};
        if (held.has(name)) {
          if (ifAvailable) return work(null);
          await new Promise<void>((go) => queue.set(name, [...(queue.get(name) ?? []), go]));
        }
        held.add(name);
        try {
          return await work({ name });
        } finally {
          const next = queue.get(name)?.shift();
          if (next === undefined) held.delete(name);
          else next();
        }
      },
      query: async () => ({ held: [...held].map((name) => ({ name })) }),
    };
  }
  const SEEDS = Number(process.env.SEEDS ?? 5);
  const PICKUPS = ["k1", "k2"];
  const MISSIONS = ["m1", "m2", "m3"];
  const PARCELS = MISSIONS.flatMap((m) => ["p1", "p2"].map((p) => [m, p] as const));
  type Inside = {
    update(change: (s: unknown) => unknown): boolean;
    onStorage(event: { key: string }): void;
  };

  /** What the clock that is wrong can be out by, in seconds. */
  const SKEWS = [0, 200, 245, 270, 285, 295, 600, -270, -600, 90_000, -90_000];

  /**
   * One run; returns what went wrong. `storage`: a tab's writes fail now and then. `clock` (#582): they never do, and the phone's clock
   * is wrong, is corrected and set again, the phone sleeps and pages are reopened; no time may cost the driver a proof.
   */
  async function run(seed: number, mode: "storage" | "clock" = "storage"): Promise<string[]> {
    const clocked = mode === "clock";
    resetSenders();
    localStorage.clear();
    files.clear();
    server = fakeServer();
    vi.stubGlobal("navigator", { onLine: true, locks: queuedLocks() });
    const next = random(seed);
    const failing = new Set<DeliverySender>();
    /** Milliseconds since the start: the true time, how much of it the phone slept through, and how far its clock is out. */
    const phone = { real: 0, slept: 0, skew: 0 };
    const clocks = new Map<DeliverySender, DriverClock>();
    const wall = () => Date.parse(NOW) + phone.real + phone.skew;
    const pass = (ms: number) => {
      phone.real += ms;
      server.now = phone.real / 1000;
      vi.setSystemTime(wall());
    };
    /** The `Date` header of an answer: whole seconds. */
    const header = () =>
      new Date(Math.floor(Date.parse(at(server.now)) / 1000) * 1000).toISOString();
    if (clocked) {
      vi.useFakeTimers({ toFake: ["Date"] });
      phone.skew = SKEWS[Math.floor(next() * SKEWS.length)]! * 1000;
      pass(0);
      server.heard = () => {
        for (const clock of clocks.values()) clock.observe(header());
      };
    }
    const inside = (tab: DeliverySender) => tab as unknown as Inside;
    let tabs: DeliverySender[] = [];
    /** A page: its own count of the time that passed, from zero. */
    const open = (): DeliverySender => {
      const opened = phone.real - phone.slept;
      const clock = createDriverClock({
        phoneNow: wall,
        elapsed: () => phone.real - phone.slept - opened,
      });
      const tab = clocked ? new DeliverySender("d1", clock) : new DeliverySender("d1");
      if (clocked) clocks.set(tab, clock);
      const write = inside(tab).update.bind(tab);
      inside(tab).update = (change) => {
        const before = localStorage.getItem(queueKey("d1"));
        broken.row = failing.has(tab);
        try {
          return write(change);
        } finally {
          broken.row = false;
          if (localStorage.getItem(queueKey("d1")) !== before)
            for (const other of tabs)
              if (other !== tab)
                setTimeout(() => inside(other).onStorage({ key: queueKey("d1") }), 0);
        }
      };
      tab.start(
        clocked
          ? {
              noteServerTime: () => {},
              refresh: async () => {
                if (!server.offline) clock.observe(header());
              },
            }
          : deps,
      );
      return tab;
    };
    tabs = [open(), open()];
    for (const m of MISSIONS) server.finishedAfter.set(m, 2);
    // A slow clock in one run of three: the first presses are dated before the acceptance. Not with a storage that fails too: a proof
    // that one tab holds in memory only is not seen behind the arrival the other tab sends.
    const slow = !clocked && next() < 0.33;
    for (const m of [...MISSIONS, ...PICKUPS]) {
      server.state.set(m, "accepted");
      if (slow) server.acceptedAt.set(m, 8);
      if (clocked) server.acceptedAt.set(m, 0);
    }
    if (clocked) server.heard!();
    else server.now = 60;
    /** By mission, what was pressed, in order. */
    const order = new Map<string, string[]>();
    const press = (m: string, what: string) => {
      const list = order.get(m) ?? [];
      if (!list.includes(what)) order.set(m, [...list, what]);
    };
    /** With a clock of its own, a press is dated by it, as the screens do. */
    const dated = <T extends Made>(tab: DeliverySender, made: T): T => {
      if (!clocked) return made;
      const time = clocks.get(tab)!.press();
      const a = made.action;
      if (a.kind === "proof") Object.assign(a.request, { occurredAt: time, clientSentAt: time });
      else if (a.kind === "failure" || a.kind === "pickupFailure") a.failure.occurredAt = time;
      else a.event.occurredAt = time;
      return made;
    };
    /** What a tab's screens show: the server's state, moved on by the arrival it holds or saw answered (`mission-view.ts`). */
    const shown = (tab: DeliverySender, m: string) => {
      const [view] = missionView(
        [{ id: m, status: server.state.get(m) ?? "arrived" } as Mission],
        tab.getSnapshot().state.items,
        tab.getSnapshot().state.moved,
      );
      return view!.status;
    };
    /** The press of "Je suis arrivé", which every step after it needs. */
    const arrive = (tab: DeliverySender, m: string, seconds: number) => {
      const left = new AbortController();
      if (next() < 0.6) setTimeout(() => left.abort(), 0);
      const made = dated(tab, arrival(m, seconds));
      press(m, `${m} arrived`);
      void tab.submit(made.action, { left: left.signal }).then(note(`${m} arrival`));
    };
    const collected = new Set<string>();
    const pressed = new Set<string>();
    const typed = new Set<string>();
    const refused: string[] = [];
    const note = (key: string) => (out: Outcome) => {
      if (out.kind === "refused") {
        refused.push(`${key} ${out.reason}`);
      }
      if (out.kind === "kept") void out.later?.then(note(key));
    };
    for (let step = 0; step < 25; step += 1) {
      if (clocked) {
        const ms = 1000 + Math.floor(next() * 399_000);
        // Asleep: the clock goes on, the page's count does not.
        if (next() < 0.15) phone.slept += ms;
        if (next() < 0.15) phone.skew = SKEWS[Math.floor(next() * SKEWS.length)]! * 1000;
        pass(ms);
        // The server takes the next event of this mission, and its answer is lost.
        if (next() < 0.2) server.lost.add(MISSIONS[Math.floor(next() * MISSIONS.length)]!);
      }
      const nth = next() < 0.5 ? 0 : 1;
      let tab = tabs[nth]!;
      const what = next();
      if (clocked && what < 0.15) {
        // Closed, and opened again.
        if (what < 0.08) {
          tab.stop();
          clocks.delete(tab);
          tab = open();
          tabs[nth] = tab;
        }
      } else if (what < 0.15) {
        if (!failing.delete(tab) && !slow) failing.add(tab);
      } else if (what < 0.3) server.offline = !server.offline;
      else if (what < 0.4) void tab.retry();
      else if (what < 0.5) {
        const m = PICKUPS[Math.floor(next() * PICKUPS.length)]!;
        // A clock set back now and then: the arrival still goes first.
        const seconds = next() < 0.2 ? 1 : step + 1;
        if (shown(tab, m) === "accepted") arrive(tab, m, step + 1);
        else if (shown(tab, m) === "arrived" && !collected.has(m)) {
          collected.add(m);
          const failed = next() < 0.3;
          const made = dated(tab, failed ? pickupFail(m, seconds) : pickup(m, seconds, 48_500));
          press(m, `${m} ${failed ? "pickupFailed" : "pickedUp"}`);
          const left = new AbortController();
          if (next() < 0.6) setTimeout(() => left.abort(), 0);
          void tab.submit(made.action, { ...made.options, left: left.signal }).then(note(m));
        }
      } else if (what < 0.8) {
        const [m, p] = PARCELS[Math.floor(next() * PARCELS.length)]!;
        if (shown(tab, m) === "accepted") {
          arrive(tab, m, step + 1);
          continue;
        }
        if (pressed.has(`${m} ${p}`)) continue;
        pressed.add(`${m} ${p}`);
        const failed = next() < 0.2;
        const made = dated(tab, failed ? failure(m, [p], step + 1) : photo(m, p, step + 1));
        press(m, `${m} ${failed ? "failure" : "photo"} ${p}`);
        const left = new AbortController();
        if (next() < 0.6) setTimeout(() => left.abort(), 0);
        void tab
          .submit(made.action, {
            ...made.options,
            left: left.signal,
            mission: { parcelIds: ["p1", "p2"], cashMillimes: 48_500, someFailed: false },
          })
          .then(note(`${m} ${p}`));
      } else {
        const due = Object.entries(tab.getSnapshot().state.finished).find(
          ([, f]) => f.cashMillimes !== null && !f.cashEntered,
        );
        if (due !== undefined) {
          typed.add(due[0]);
          tab.queueCash(money(due[0]));
        }
      }
      if (next() < 0.8) await flush();
    }
    // The network and the storage are back.
    server.offline = false;
    failing.clear();
    for (let i = 0; i < 4; i += 1)
      for (const tab of tabs) {
        if (clocked) pass(30_000);
        await tab.retry();
        await flush();
      }
    for (const tab of tabs) tab.stop();

    const row = loadQueue("d1", { keepDone: true });
    const wrong: string[] = row.items.map((i) => `left ${itemId(i)}`);
    wrong.push(...server.early.map((e) => `before the arrival: ${e}`));
    // Two tabs may press in one order and send in the other: the server's own refusal of a late proof is no fault of the row.
    const problems = [
      ...Object.values(row.problems).map((p) => `${p.missionId} ${p.parcelId} ${p.problem.reason}`),
      ...refused,
    ];
    // Two tabs, one unable to write, may both press "Je suis arrivé": the second is refused and takes nothing with it.
    // Dated before the acceptance with nothing behind it, an arrival is refused too: the driver presses again.
    const twice = (p: string) => /arrival (illegalMove|invalidTime)$/.test(p);
    wrong.push(
      ...problems
        .filter((p) =>
          clocked ? !/arrival illegalMove$/.test(p) : !p.endsWith("timeOutOfWindow") && !twice(p),
        )
        .map((p) => `problem ${p}`),
    );
    if (clocked) {
      vi.useRealTimers();
      for (const [m, list] of order) {
        const done = server.effects.filter((e) => e.startsWith(`${m} `) && !e.endsWith("cash"));
        for (const what of list)
          if (done.filter((e) => e === what).length !== 1) wrong.push(`${what}: not one effect`);
        if (done.join() !== list.filter((w) => done.includes(w)).join())
          wrong.push(`${m} order: pressed ${list.join()} done ${done.join()}`);
      }
    }
    for (const m of PICKUPS) {
      const ended = server.effects.filter(
        (e) => e === `${m} pickedUp` || e === `${m} pickupFailed`,
      );
      if (ended.length !== (collected.has(m) ? 1 : 0)) wrong.push(`${m}: ${ended.length} ends`);
      const sent = server.effects.filter((e) => e === `${m} cash`).length;
      if (sent > 1) wrong.push(`${m} cash sent twice`);
      if (typed.has(m) && sent === 0) wrong.push(`${m} cash typed, never entered`);
      const asked = row.finished[m]?.cashEntered === false;
      if (ended[0] === `${m} pickedUp` && sent === 0 && !asked) wrong.push(`${m} cash never asked`);
    }
    const late = (key: string) => problems.some((p) => p.startsWith(key));
    const settled = (m: string) =>
      server.effects.filter(
        (e) => e.startsWith(`${m} `) && !e.endsWith("cash") && !e.endsWith("arrived"),
      );
    for (const key of pressed) {
      const [m, p] = key.split(" ") as [string, string];
      const effects = settled(m).filter((e) => e.endsWith(p)).length;
      if (effects > 1 || (effects === 0 && !late(key))) wrong.push(`${key}: ${effects} effects`);
    }
    for (const m of MISSIONS) {
      const sent = server.effects.filter((e) => e === `${m} cash`).length;
      const asked = row.finished[m]?.cashEntered === false;
      if (sent > 1) wrong.push(`${m} cash sent twice`);
      if (sent === 1 && asked) wrong.push(`${m} cash asked again`);
      if (late(m)) continue;
      if (typed.has(m) && sent === 0) wrong.push(`${m} cash typed, never entered`);
      // A mission whose last parcel fails asks for no cash (0052).
      // Also when the failure of the other parcel ended it.
      if (settled(m).length === 2 && settled(m).some((e) => e.includes("photo")))
        if (!typed.has(m) && !asked) wrong.push(`${m} cash never asked`);
    }
    return wrong;
  }

  // With SEEDS set, the groups do not overlap.
  const GROUPS = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => 1 + k * Math.max(10, SEEDS));
  const TIMEOUT = Math.max(60_000, SEEDS * 2_000);
  const faultsFrom = async (from: number, mode?: "clock") => {
    const faults: Record<number, string[]> = {};
    for (let seed = from; seed < from + SEEDS; seed += 1) {
      const wrong = await run(seed, mode);
      if (wrong.length > 0) faults[seed] = wrong;
    }
    return faults;
  };

  it.each(GROUPS)(
    "seeds from %i: nothing lost, repeated or falsely called lost",
    async (from) => expect(await faultsFrom(from)).toEqual({}),
    TIMEOUT,
  );

  it.each(GROUPS)(
    "seeds from %i: a wrong phone clock never has a proof refused",
    async (from) => expect(await faultsFrom(from, "clock")).toEqual({}),
    TIMEOUT,
  );
});
