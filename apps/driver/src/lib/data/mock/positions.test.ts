import { beforeEach, describe, expect, it, vi } from "vitest";
import { SAMI } from "../fixtures/drivers";
import { createMockAuthPort, enrollDevice } from "./auth";
import { createMockDutyPort } from "./duty";
import {
  createMockPositionPort,
  POSITIONS_KEY,
  readPositionStats,
  resetPositionStats,
} from "./positions";

const DEVICE = "11111111-1111-4111-8111-111111111111";
const auth = createMockAuthPort();
const duty = createMockDutyPort(auth);
const positions = createMockPositionPort(auth);
const item = (id: string) => ({
  eventId: id,
  occurredAt: "2026-12-16T10:00:00.000Z",
  lat: 36.8,
  lng: 10.18,
  accuracyM: 10,
});

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("fg.driver.deviceId", DEVICE);
  enrollDevice(DEVICE, SAMI.id);
  await auth.signIn(SAMI.pin);
});

describe("T13 LIV-02 mock positions", () => {
  it("T13 on duty: recorded; a replay of a known event id is ignored; no coordinates are stored", async () => {
    await duty.set(SAMI.id, true);
    expect(await positions.send(SAMI.id, [item("a"), item("b")])).toEqual({
      kind: "ok",
      recorded: 2,
      ignored: 0,
    });
    expect(await positions.send(SAMI.id, [item("b"), item("c")])).toEqual({
      kind: "ok",
      recorded: 1,
      ignored: 1,
    });
    const raw = localStorage.getItem(POSITIONS_KEY) ?? "";
    expect(raw).not.toContain("36.8");
    expect(JSON.parse(raw)[SAMI.id].recorded).toBe(3);
  });

  it("T13 off duty: every point is ignored", async () => {
    expect(await positions.send(SAMI.id, [item("a")])).toEqual({
      kind: "ok",
      recorded: 0,
      ignored: 1,
    });
  });

  it("T13 the offline switch makes it unreachable", async () => {
    await duty.set(SAMI.id, true);
    localStorage.setItem("fg.driver.mock.offline", "1");
    expect(await positions.send(SAMI.id, [item("a")])).toEqual({ kind: "unavailable" });
  });

  it("T13 another driver than the signed-in one is ended; damaged storage never throws", async () => {
    expect(await positions.send("someone-else", [item("a")])).toEqual({ kind: "ended" });
    await duty.set(SAMI.id, true);
    localStorage.setItem(POSITIONS_KEY, "{not json");
    expect((await positions.send(SAMI.id, [item("a")])).kind).toBe("ok");
    localStorage.setItem(POSITIONS_KEY, JSON.stringify({ [SAMI.id]: { received: 4 } }));
    expect((await positions.send(SAMI.id, [item("a")])).kind).toBe("ok");
  });

  it("T13 LIV-02 keeps first and last point time, the longest gap and the longest wait, never coordinates", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await duty.set(SAMI.id, true);
    const at = (id: string, time: string) => ({ ...item(id), occurredAt: `2026-12-16T${time}Z` });
    vi.setSystemTime(new Date("2026-12-16T10:00:00Z"));
    await positions.send(SAMI.id, [at("a", "10:00:00.000"), at("b", "10:00:30.000")]);
    vi.setSystemTime(new Date("2026-12-16T10:01:00Z"));
    await positions.send(SAMI.id, [at("c", "10:02:10.000")]);
    vi.setSystemTime(new Date("2026-12-16T10:04:00Z"));
    await positions.send(SAMI.id, [at("d", "10:02:40.000")]);
    expect(readPositionStats(SAMI.id)).toEqual({
      recorded: 4,
      firstAt: "2026-12-16T10:00:00.000Z",
      lastAt: "2026-12-16T10:02:40.000Z",
      maxGapS: 100,
      maxWaitS: 180,
    });
    expect(localStorage.getItem(POSITIONS_KEY)).not.toContain("36.8");
    resetPositionStats(SAMI.id);
    expect(readPositionStats(SAMI.id)).toEqual({
      recorded: 0,
      firstAt: null,
      lastAt: null,
      maxGapS: 0,
      maxWaitS: 0,
    });
    vi.useRealTimers();
  });
});
