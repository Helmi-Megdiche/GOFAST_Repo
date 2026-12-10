import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MISSION_ACCEPT_DELAY_S,
  MISSION_NEXT,
  REFUSAL_REASON_MAX_LENGTH,
  type MissionStatus,
} from "@fastgo/domain";
import { AMINE, SAMI } from "../fixtures/drivers";
import { FIXTURE_MISSIONS, type FixtureMission } from "../fixtures/missions";
import { createMockAuthPort, enrollDevice } from "./auth";
import { createDevOfferTool } from "./dev-offers";
import { createMockDutyPort } from "./duty";
import { createMockMissionPort } from "./missions";
import { MISSIONS_KEY, MISSION_EVENTS_KEY } from "./tables";

const DEVICE = "11111111-1111-4111-8111-111111111111";
const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);
const EV1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EV2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const EV3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
/** A refusal of the port: the mock server's time is the app clock (`at`, default: the fixed test time). */
const no = (reason: string, at = T0) => ({
  ok: false,
  reason,
  serverNow: new Date(at).toISOString(),
});
const ev = (eventId: string, occurredAt = new Date(T0).toISOString()) => ({ eventId, occurredAt });
const REASON = "Trop loin pour moi";
const ALL_STATUSES = Object.keys(MISSION_NEXT) as MissionStatus[];

const auth = createMockAuthPort();
const duty = createMockDutyPort(auth);
const port = createMockMissionPort(auth, duty);
const devTool = createDevOfferTool(auth, duty);

const base: FixtureMission = {
  ...(FIXTURE_MISSIONS[0] as FixtureMission),
  id: "mis-x",
  driverId: SAMI.id,
  status: "proposed",
  offeredAt: new Date(T0 - 10_000).toISOString(),
  expiresAt: new Date(T0 + 110_000).toISOString(),
};

/** Stores exactly these missions (an empty `{}` table does not seed the fixtures). */
function putMissions(...rows: Partial<FixtureMission>[]) {
  const table = Object.fromEntries(rows.map((r) => [r.id, { ...base, ...r }]));
  localStorage.setItem(MISSIONS_KEY, JSON.stringify(table));
}
const stored = () => [localStorage.getItem(MISSIONS_KEY), localStorage.getItem(MISSION_EVENTS_KEY)];
const statusOf = (id: string) =>
  (JSON.parse(localStorage.getItem(MISSIONS_KEY) ?? "{}") as Record<string, FixtureMission>)[id]
    ?.status;
const eventRows = () =>
  Object.values(
    JSON.parse(localStorage.getItem(MISSION_EVENTS_KEY) ?? "{}") as Record<
      string,
      Record<string, unknown>
    >,
  );

/** Makes writes of one key (or every key) throw, like a full storage. Returns the function that puts storage back. */
function failWrites(onlyKey?: string): () => void {
  const real = localStorage.setItem.bind(localStorage);
  const spy = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (onlyKey === undefined || key === onlyKey) throw new Error("full");
    real(key, value);
  });
  return () => spy.mockImplementation(real);
}

async function signInOnDuty() {
  enrollDevice(DEVICE, SAMI.id);
  await auth.signIn(SAMI.pin);
  await duty.set(SAMI.id, true);
}

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  localStorage.setItem("fg.driver.deviceId", DEVICE);
  await signInOnDuty();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("mission port: server time (S2)", () => {
  it("every answer carries the server's time, as an ISO date", async () => {
    const at = new Date(T0).toISOString();
    expect((await port.list(SAMI.id)).serverNow).toBe(at);
    expect((await port.offers(SAMI.id)).serverNow).toBe(at);
    expect((await port.accept("mis-1", ev(EV1))).serverNow).toBe(at);
    expect((await port.refuse("mis-2", REASON, ev(EV2))).serverNow).toBe(at);
    vi.setSystemTime(T0 + 7000);
    expect((await port.offers(SAMI.id)).serverNow).toBe(new Date(T0 + 7000).toISOString());
  });
});

describe("mission port: reading (LIV-04)", () => {
  it("first launch seeds the fixtures: Sami has the three missions of AL04, oldest offer first", async () => {
    const list = (await port.list(SAMI.id)).missions;
    expect(list.map((m) => [m.id, m.kind, m.status])).toEqual([
      ["mis-1", "pickup", "accepted"],
      ["mis-2", "delivery", "accepted"],
      ["mis-3", "pickup", "accepted"],
    ]);
    expect(list[0]).toMatchObject({ trackingCode: "FG-7K4M-2QXP", cashMillimes: 48_500 });
    expect(list[0]?.pickup.name).toBe("Boutique Yasmine");
  });

  it("an empty stored table is an empty list, and does not bring the fixtures back", async () => {
    putMissions();
    expect((await port.list(SAMI.id)).missions).toEqual([]);
  });

  it("a damaged table never throws and reads as empty", async () => {
    localStorage.setItem(MISSIONS_KEY, "{not json");
    expect((await port.list(SAMI.id)).missions).toEqual([]);
    localStorage.setItem(MISSIONS_KEY, JSON.stringify({ a: { id: "a" }, b: 3 }));
    expect((await port.list(SAMI.id)).missions).toEqual([]);
  });

  it("never shows a row of another driver, and the screen model carries no driver id", async () => {
    const list = (await port.list(SAMI.id)).missions;
    expect(list.some((m) => m.id === "mis-amine")).toBe(false);
    for (const m of list) expect("driverId" in m).toBe(false);
  });

  it("a driver who is not signed in cannot read (RV-19)", async () => {
    await expect(port.list(AMINE.id)).rejects.toThrow();
    await expect(port.offers(AMINE.id)).rejects.toThrow();
  });

  it("offers: only proposed, not expired, oldest first, for this driver", async () => {
    putMissions(
      { id: "late", offeredAt: new Date(T0 - 1000).toISOString() },
      { id: "early", offeredAt: new Date(T0 - 5000).toISOString() },
      { id: "past", expiresAt: new Date(T0).toISOString() },
      { id: "other", driverId: AMINE.id },
      ...ALL_STATUSES.filter((s) => s !== "proposed").map((status) => ({
        id: `s-${status}`,
        status,
      })),
    );
    expect((await port.offers(SAMI.id)).missions.map((m) => m.id)).toEqual(["early", "late"]);
  });

  it("offers: nothing while off duty, even with a proposed mission stored (LIV-02)", async () => {
    putMissions({ id: "m1" });
    expect((await port.offers(SAMI.id)).missions.map((m) => m.id)).toEqual(["m1"]);
    await duty.set(SAMI.id, false);
    expect((await port.offers(SAMI.id)).missions).toEqual([]);
  });
});

describe("mission port: accept (LIV-03)", () => {
  beforeEach(() => putMissions({ id: "m1" }));

  it("proposed to accepted, kept in storage, one event with the phone's id and time and the reception time", async () => {
    vi.setSystemTime(T0 + 5000);
    const result = await port.accept("m1", ev(EV1));
    expect(result).toMatchObject({ ok: true, mission: { id: "m1", status: "accepted" } });
    expect(statusOf("m1")).toBe("accepted");
    expect(eventRows()).toHaveLength(1);
    expect(eventRows()[0]).toMatchObject({
      missionId: "m1",
      action: "accept",
      from: "proposed",
      to: "accepted",
      occurredAt: new Date(T0).toISOString(),
      receivedAt: new Date(T0 + 5000).toISOString(),
    });
    expect((await port.list(SAMI.id)).missions[0]?.status).toBe("accepted");
    expect((await port.offers(SAMI.id)).missions).toEqual([]);
  });

  it("the same event id again gives the same answer and changes nothing (R402)", async () => {
    const first = await port.accept("m1", ev(EV1));
    const after = stored();
    // time moves on and the stored mission moves on too: the repeat still gets the first answer
    vi.setSystemTime(T0 + 500_000);
    // the mission and the verdict are the first answer's; the server time is the time of this reply
    expect(await port.accept("m1", ev(EV1))).toEqual({
      ...first,
      serverNow: new Date(T0 + 500_000).toISOString(),
    });
    expect(stored()).toEqual(after);
    expect(eventRows()).toHaveLength(1);
  });

  it("the same event id with another body is refused, and nothing changes", async () => {
    await port.accept("m1", ev(EV1));
    const after = stored();
    // another action
    expect(await port.refuse("m1", REASON, ev(EV1))).toEqual(no("eventReused"));
    // another time
    expect(await port.accept("m1", ev(EV1, new Date(T0 + 1).toISOString()))).toEqual(
      no("eventReused"),
    );
    expect(stored()).toEqual(after);
  });

  it("the same event id for another mission is refused", async () => {
    putMissions({ id: "m1" }, { id: "m2" });
    await port.accept("m1", ev(EV1));
    const after = stored();
    expect(await port.accept("m2", ev(EV1))).toEqual(no("eventReused"));
    expect(stored()).toEqual(after);
    expect(statusOf("m2")).toBe("proposed");
  });

  it("another driver cannot reuse the event id of Sami", async () => {
    await port.accept("m1", ev(EV1));
    localStorage.setItem(
      MISSIONS_KEY,
      JSON.stringify({ a: { ...base, id: "a", driverId: AMINE.id } }),
    );
    // Amine's own session: the stored fingerprint holds Sami's id
    localStorage.removeItem("fg.driver.session");
    enrollDevice(DEVICE, AMINE.id);
    await auth.signIn(AMINE.pin);
    await duty.set(AMINE.id, true);
    expect(await port.accept("a", ev(EV1))).toEqual(no("eventReused"));
    expect(statusOf("a")).toBe("proposed");
  });

  it("after the expiry it is refused (expired), even before anything marked it expired, and nothing is written", async () => {
    const before = stored();
    vi.setSystemTime(T0 + 110_000); // exactly expires_at
    expect(await port.accept("m1", ev(EV1))).toEqual(no("expired", T0 + 110_000));
    vi.setSystemTime(T0 + 999_000);
    expect(await port.accept("m1", ev(EV2))).toEqual(no("expired", T0 + 999_000));
    expect(stored()).toEqual(before);
    expect(statusOf("m1")).toBe("proposed");
  });

  it("one millisecond before expires_at it is still accepted", async () => {
    vi.setSystemTime(T0 + 110_000 - 1);
    expect((await port.accept("m1", ev(EV1))).ok).toBe(true);
  });

  it("an unreadable expires_at fails closed", async () => {
    putMissions({ id: "m1", expiresAt: "not a date" });
    expect(await port.accept("m1", ev(EV1))).toEqual(no("expired"));
  });

  it("off duty it is refused (offDuty) and nothing is written", async () => {
    await duty.set(SAMI.id, false);
    const before = stored();
    expect(await port.accept("m1", ev(EV1))).toEqual(no("offDuty"));
    expect(stored()).toEqual(before);
  });

  it.each(ALL_STATUSES.filter((s) => s !== "proposed"))(
    "a mission already %s cannot be accepted: illegalMove, nothing written (RV-01, RV-04)",
    async (status) => {
      putMissions({ id: "m1", status });
      const before = stored();
      expect(await port.accept("m1", ev(EV1))).toEqual(no("illegalMove"));
      expect(stored()).toEqual(before);
    },
  );

  it("accepting twice with two event ids: the second is illegalMove, not a second event", async () => {
    await port.accept("m1", ev(EV1));
    expect(await port.accept("m1", ev(EV2))).toEqual(no("illegalMove"));
    expect(eventRows()).toHaveLength(1);
  });

  it("another driver's mission and an unknown id are notFound, nothing written", async () => {
    putMissions({ id: "m1" }, { id: "theirs", driverId: AMINE.id });
    const before = stored();
    expect(await port.accept("theirs", ev(EV1))).toEqual(no("notFound"));
    expect(await port.accept("nope", ev(EV2))).toEqual(no("notFound"));
    expect(await port.refuse("theirs", REASON, ev(EV3))).toEqual(no("notFound"));
    expect(stored()).toEqual(before);
  });

  it("nobody signed in: notFound, nothing written", async () => {
    auth.signOut();
    const before = stored();
    expect(await port.accept("m1", ev(EV1))).toEqual(no("notFound"));
    expect(stored()).toEqual(before);
  });

  it.each([
    ["not a uuid", { eventId: "abc", occurredAt: new Date(T0).toISOString() }],
    ["empty id", { eventId: "", occurredAt: new Date(T0).toISOString() }],
    ["no date", { eventId: EV1, occurredAt: "" }],
    ["bad date", { eventId: EV1, occurredAt: "yesterday" }],
  ])("a malformed event (%s) is refused (invalidEvent)", async (_name, event) => {
    const before = stored();
    expect(await port.accept("m1", event)).toEqual(no("invalidEvent"));
    expect(stored()).toEqual(before);
  });

  it("a failed write changes nothing: the mission is rolled back when the event cannot be stored (RV-04)", async () => {
    const before = stored();
    const restore = failWrites(MISSION_EVENTS_KEY);
    expect(await port.accept("m1", ev(EV1))).toEqual(no("unavailable"));
    restore();
    expect(stored()).toEqual(before);
    // and the same event id is still free for a retry
    expect((await port.accept("m1", ev(EV1))).ok).toBe(true);
  });
});

describe("mission port: refuse (LIV-03, refus motivé)", () => {
  beforeEach(() => putMissions({ id: "m1" }));

  it("proposed to refused, with the trimmed reason kept in the event", async () => {
    const result = await port.refuse("m1", `  ${REASON}  `, ev(EV1));
    expect(result).toMatchObject({ ok: true, mission: { status: "refused" } });
    expect(statusOf("m1")).toBe("refused");
    expect(eventRows()[0]).toMatchObject({ action: "refuse", to: "refused", reason: REASON });
    expect((await port.offers(SAMI.id)).missions).toEqual([]);
  });

  it("refusing while off duty is allowed (M5: the rule is an open question in CLAUDE.md; this documents what the mock does)", async () => {
    await duty.set(SAMI.id, false);
    const result = await port.refuse("m1", REASON, ev(EV1));
    expect(result).toMatchObject({ ok: true, mission: { status: "refused" } });
    expect(statusOf("m1")).toBe("refused");
  });

  it.each([
    ["empty", ""],
    ["spaces", "    "],
    ["too short", "ab"],
    ["too long", "x".repeat(REFUSAL_REASON_MAX_LENGTH + 1)],
  ])("a reason that is %s is refused (invalidReason), nothing written", async (_name, reason) => {
    const before = stored();
    expect(await port.refuse("m1", reason, ev(EV1))).toEqual(no("invalidReason"));
    expect(stored()).toEqual(before);
  });

  it("the same event again gives the same answer; another reason with that id is refused", async () => {
    const first = await port.refuse("m1", REASON, ev(EV1));
    expect(await port.refuse("m1", REASON, ev(EV1))).toEqual(first);
    expect(await port.refuse("m1", "Autre raison", ev(EV1))).toEqual(no("eventReused"));
    expect(eventRows()).toHaveLength(1);
  });

  it("after the expiry it is refused (expired), nothing written", async () => {
    vi.setSystemTime(T0 + 200_000);
    const before = stored();
    expect(await port.refuse("m1", REASON, ev(EV1))).toEqual(no("expired", T0 + 200_000));
    expect(stored()).toEqual(before);
  });

  it.each(ALL_STATUSES.filter((s) => s !== "proposed"))(
    "a mission already %s cannot be refused: illegalMove, nothing written",
    async (status) => {
      putMissions({ id: "m1", status });
      const before = stored();
      expect(await port.refuse("m1", REASON, ev(EV1))).toEqual(no("illegalMove"));
      expect(stored()).toEqual(before);
    },
  );

  it("an accepted mission cannot be refused afterwards", async () => {
    await port.accept("m1", ev(EV1));
    expect(await port.refuse("m1", REASON, ev(EV2))).toEqual(no("illegalMove"));
    expect(statusOf("m1")).toBe("accepted");
  });
});

describe("mission port: expiry (mock server step)", () => {
  it("moves a proposed mission to expired at expires_at, with one event, and only then", async () => {
    putMissions({ id: "m1" });
    expect(await port.expireDue(T0 + 110_000 - 1)).toEqual([]);
    expect(statusOf("m1")).toBe("proposed");
    expect(await port.expireDue(T0 + 110_000)).toEqual(["m1"]);
    expect(statusOf("m1")).toBe("expired");
    expect(eventRows()).toHaveLength(1);
    expect(eventRows()[0]).toMatchObject({ action: "expire", from: "proposed", to: "expired" });
    // a second run finds nothing to do
    const after = stored();
    expect(await port.expireDue(T0 + 999_000)).toEqual([]);
    expect(stored()).toEqual(after);
  });

  it("touches only proposed missions, whatever the other states (every state tried)", async () => {
    putMissions(
      ...ALL_STATUSES.map((status) => ({
        id: `s-${status}`,
        status,
        expiresAt: new Date(T0).toISOString(),
      })),
    );
    expect(await port.expireDue(T0 + 1)).toEqual(["s-proposed"]);
    for (const status of ALL_STATUSES.filter((s) => s !== "proposed"))
      expect(statusOf(`s-${status}`)).toBe(status);
    expect(statusOf("s-proposed")).toBe("expired");
  });

  it("an expired mission can no longer be accepted (illegalMove) or shown as an offer", async () => {
    putMissions({ id: "m1" });
    await port.expireDue(T0 + 200_000);
    vi.setSystemTime(T0 - 1000); // even with a clock that went back
    expect(await port.accept("m1", ev(EV1))).toEqual(no("illegalMove", T0 - 1000));
    expect((await port.offers(SAMI.id)).missions).toEqual([]);
  });

  it("a failed write throws and changes nothing", async () => {
    putMissions({ id: "m1" });
    const before = stored();
    const restore = failWrites();
    await expect(port.expireDue(T0 + 200_000)).rejects.toThrow();
    restore();
    expect(stored()).toEqual(before);
  });
});

describe("mock tool: send a new offer (dev only)", () => {
  it("offers a proposed mission that expires after the accept delay, and it shows as an offer", async () => {
    putMissions();
    const result = await devTool.sendTestOffer(SAMI.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mission.status).toBe("proposed");
    expect(Date.parse(result.mission.expiresAt) - Date.parse(result.mission.offeredAt)).toBe(
      MISSION_ACCEPT_DELAY_S * 1000,
    );
    expect((await port.offers(SAMI.id)).missions.map((m) => m.id)).toEqual([result.mission.id]);
  });

  it("creates nothing while off duty", async () => {
    putMissions();
    await duty.set(SAMI.id, false);
    const before = stored();
    expect(await devTool.sendTestOffer(SAMI.id)).toEqual({ ok: false, reason: "offDuty" });
    expect(stored()).toEqual(before);
  });

  it("refuses for a driver who is not the signed-in one", async () => {
    putMissions();
    expect(await devTool.sendTestOffer(AMINE.id)).toEqual({ ok: false, reason: "notFound" });
  });
});
