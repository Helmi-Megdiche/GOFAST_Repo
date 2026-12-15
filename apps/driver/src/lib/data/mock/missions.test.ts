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
import { MISSIONS_KEY } from "./tables";

const DEVICE = "11111111-1111-4111-8111-111111111111";
const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);
/** A refusal of the port: the mock server's time is the app clock (`at`, default: the fixed test time). */
const no = (reason: string, at = T0) => ({
  ok: false,
  reason,
  serverNow: new Date(at).toISOString(),
});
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
  expiresAt: new Date(T0 + 110_000).toISOString() as string | null,
};

/** Stores exactly these missions (an empty `{}` table does not seed the fixtures). */
function putMissions(...rows: Partial<FixtureMission>[]) {
  const table = Object.fromEntries(rows.map((r) => [r.id, { ...base, ...r }]));
  localStorage.setItem(MISSIONS_KEY, JSON.stringify(table));
}
const stored = () => localStorage.getItem(MISSIONS_KEY);
const statusOf = (id: string) =>
  (JSON.parse(localStorage.getItem(MISSIONS_KEY) ?? "{}") as Record<string, FixtureMission>)[id]
    ?.status;
const rowOf = (id: string) =>
  (
    JSON.parse(localStorage.getItem(MISSIONS_KEY) ?? "{}") as Record<
      string,
      Record<string, unknown>
    >
  )[id];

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
    putMissions({ id: "m1" }, { id: "m2" });
    const at = new Date(T0).toISOString();
    expect((await port.list(SAMI.id)).serverNow).toBe(at);
    expect((await port.offers(SAMI.id)).serverNow).toBe(at);
    expect((await port.accept("m1")).serverNow).toBe(at);
    expect((await port.refuse("m2", REASON)).serverNow).toBe(at);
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

  it("the list holds live missions only: proposed, accepted and arrived (contract: no refused, expired or finished)", async () => {
    putMissions(...ALL_STATUSES.map((status) => ({ id: `s-${status}`, status })));
    const ids = (await port.list(SAMI.id)).missions.map((m) => m.id).sort();
    expect(ids).toEqual(["s-accepted", "s-arrived", "s-proposed"]);
  });

  it("a proposed mission past its expires_at is not listed, one with no delay always is", async () => {
    putMissions(
      { id: "past", expiresAt: new Date(T0).toISOString() },
      { id: "open", expiresAt: null },
    );
    expect((await port.list(SAMI.id)).missions.map((m) => m.id)).toEqual(["open"]);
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

  it("an offer with expires_at null never expires, however late it is", async () => {
    putMissions({ id: "open", expiresAt: null });
    vi.setSystemTime(T0 + 30 * 86_400_000);
    expect((await port.offers(SAMI.id)).missions.map((m) => [m.id, m.expiresAt])).toEqual([
      ["open", null],
    ]);
    expect(await port.expireDue(T0 + 30 * 86_400_000)).toEqual([]);
    expect(statusOf("open")).toBe("proposed");
    expect((await port.accept("open")).ok).toBe(true);
  });

  it("the delivery stop has no name while proposed, in the list and in the offers; the pickup name is there", async () => {
    putMissions({ id: "m1" });
    const offered = (await port.offers(SAMI.id)).missions[0];
    expect(offered?.delivery.name).toBeNull();
    expect(offered?.pickup.name).toBe("Boutique Yasmine");
    expect((await port.list(SAMI.id)).missions[0]?.delivery.name).toBeNull();
    // the stored row keeps the name: it is the server that holds it back
    expect((rowOf("m1")?.delivery as { name: string }).name).toBe("Amel B.");
  });

  it.each(["accepted", "arrived"] as const)(
    "the delivery name comes with the %s state",
    async (status) => {
      putMissions({ id: "m1", status });
      expect((await port.list(SAMI.id)).missions[0]?.delivery.name).toBe("Amel B.");
    },
  );

  it("accepting gives the delivery name in the answer and in the list", async () => {
    putMissions({ id: "m1" });
    const result = await port.accept("m1");
    expect(result.ok && result.mission.delivery.name).toBe("Amel B.");
    expect((await port.list(SAMI.id)).missions[0]?.delivery.name).toBe("Amel B.");
  });
});

describe("mission port: accept (LIV-03)", () => {
  beforeEach(() => putMissions({ id: "m1" }));

  it("proposed to accepted, kept in storage; nothing else is written (no event table)", async () => {
    const result = await port.accept("m1");
    expect(result).toMatchObject({ ok: true, mission: { id: "m1", status: "accepted" } });
    expect(statusOf("m1")).toBe("accepted");
    expect(localStorage.getItem("fg.driver.mock.missionEvents")).toBeNull();
    expect((await port.list(SAMI.id)).missions[0]?.status).toBe("accepted");
    expect((await port.offers(SAMI.id)).missions).toEqual([]);
  });

  it("replay by state: an accepted mission answers ok again, writes nothing, even after the expiry and off duty", async () => {
    const first = await port.accept("m1");
    const after = stored();
    vi.setSystemTime(T0 + 500_000);
    await duty.set(SAMI.id, false);
    expect(await port.accept("m1")).toEqual({
      ...first,
      serverNow: new Date(T0 + 500_000).toISOString(),
    });
    expect(stored()).toEqual(after);
  });

  it("an accepted mission of another driver is notFound, not a replay", async () => {
    putMissions({ id: "theirs", driverId: AMINE.id, status: "accepted" });
    expect(await port.accept("theirs")).toEqual(no("notFound"));
  });

  it("after the expiry it is refused (expired), even before anything marked it expired, and nothing is written", async () => {
    const before = stored();
    vi.setSystemTime(T0 + 110_000); // exactly expires_at
    expect(await port.accept("m1")).toEqual(no("expired", T0 + 110_000));
    vi.setSystemTime(T0 + 999_000);
    expect(await port.accept("m1")).toEqual(no("expired", T0 + 999_000));
    expect(stored()).toEqual(before);
    expect(statusOf("m1")).toBe("proposed");
  });

  it("a mission in status expired answers expired (not notOffered)", async () => {
    putMissions({ id: "m1", status: "expired" });
    expect(await port.accept("m1")).toEqual(no("expired"));
    expect(await port.refuse("m1", REASON)).toEqual(no("expired"));
  });

  it("one millisecond before expires_at it is still accepted", async () => {
    vi.setSystemTime(T0 + 110_000 - 1);
    expect((await port.accept("m1")).ok).toBe(true);
  });

  it("an unreadable expires_at fails closed", async () => {
    putMissions({ id: "m1", expiresAt: "not a date" });
    expect(await port.accept("m1")).toEqual(no("expired"));
  });

  it("off duty it is refused (offDuty) and nothing is written", async () => {
    await duty.set(SAMI.id, false);
    const before = stored();
    expect(await port.accept("m1")).toEqual(no("offDuty"));
    expect(stored()).toEqual(before);
  });

  it("expired is answered before offDuty (contract order: 409 first, then 422)", async () => {
    await duty.set(SAMI.id, false);
    vi.setSystemTime(T0 + 200_000);
    expect(await port.accept("m1")).toEqual(no("expired", T0 + 200_000));
  });

  it.each(ALL_STATUSES.filter((s) => !["proposed", "accepted", "expired"].includes(s)))(
    "a mission already %s cannot be accepted: notOffered, nothing written (RV-01, RV-04)",
    async (status) => {
      putMissions({ id: "m1", status });
      const before = stored();
      expect(await port.accept("m1")).toEqual(no("notOffered"));
      expect(stored()).toEqual(before);
    },
  );

  it("accepting twice sends no second change: the second answer is the replay", async () => {
    await port.accept("m1");
    const after = stored();
    expect((await port.accept("m1")).ok).toBe(true);
    expect(stored()).toEqual(after);
  });

  it("another driver's mission and an unknown id are notFound, nothing written", async () => {
    putMissions({ id: "m1" }, { id: "theirs", driverId: AMINE.id });
    const before = stored();
    expect(await port.accept("theirs")).toEqual(no("notFound"));
    expect(await port.accept("nope")).toEqual(no("notFound"));
    expect(await port.refuse("theirs", REASON)).toEqual(no("notFound"));
    expect(stored()).toEqual(before);
  });

  it("nobody signed in: notFound, nothing written", async () => {
    auth.signOut();
    const before = stored();
    expect(await port.accept("m1")).toEqual(no("notFound"));
    expect(stored()).toEqual(before);
  });

  it("a failed write changes nothing", async () => {
    const before = stored();
    const restore = failWrites(MISSIONS_KEY);
    expect(await port.accept("m1")).toEqual(no("unavailable"));
    restore();
    expect(stored()).toEqual(before);
    expect((await port.accept("m1")).ok).toBe(true);
  });
});

describe("mission port: refuse (LIV-03, refus motivé)", () => {
  beforeEach(() => putMissions({ id: "m1" }));

  it("proposed to refused: the answer is the id and the status only, the trimmed reason is kept on the row", async () => {
    const result = await port.refuse("m1", `  ${REASON}  `);
    expect(result).toEqual({
      ok: true,
      refused: { id: "m1", status: "refused" },
      serverNow: new Date(T0).toISOString(),
    });
    expect(statusOf("m1")).toBe("refused");
    expect(rowOf("m1")?.refusalReason).toBe(REASON);
    expect((await port.offers(SAMI.id)).missions).toEqual([]);
    expect((await port.list(SAMI.id)).missions).toEqual([]);
  });

  it("the refused answer carries no place, no parcel and no reason", async () => {
    const result = await port.refuse("m1", REASON);
    expect(result.ok && Object.keys(result.refused).sort()).toEqual(["id", "status"]);
  });

  it("refusing while off duty is allowed (contract choice to confirm)", async () => {
    await duty.set(SAMI.id, false);
    const result = await port.refuse("m1", REASON);
    expect(result).toMatchObject({ ok: true, refused: { status: "refused" } });
    expect(statusOf("m1")).toBe("refused");
  });

  it.each([
    ["empty", ""],
    ["spaces", "    "],
    ["too short", "ab"],
    ["too long", "x".repeat(REFUSAL_REASON_MAX_LENGTH + 1)],
  ])("a reason that is %s is refused (invalidReason), nothing written", async (_name, reason) => {
    const before = stored();
    expect(await port.refuse("m1", reason)).toEqual(no("invalidReason"));
    expect(stored()).toEqual(before);
  });

  it("replay by state: a refused mission answers ok again, even after the expiry, and writes nothing", async () => {
    const first = await port.refuse("m1", REASON);
    const after = stored();
    vi.setSystemTime(T0 + 500_000);
    expect(await port.refuse("m1", REASON)).toEqual({
      ...first,
      serverNow: new Date(T0 + 500_000).toISOString(),
    });
    expect(stored()).toEqual(after);
  });

  it("after the expiry it is refused (expired), nothing written", async () => {
    vi.setSystemTime(T0 + 200_000);
    const before = stored();
    expect(await port.refuse("m1", REASON)).toEqual(no("expired", T0 + 200_000));
    expect(stored()).toEqual(before);
  });

  it.each(ALL_STATUSES.filter((s) => !["proposed", "refused", "expired"].includes(s)))(
    "a mission already %s cannot be refused: notOffered, nothing written",
    async (status) => {
      putMissions({ id: "m1", status });
      const before = stored();
      expect(await port.refuse("m1", REASON)).toEqual(no("notOffered"));
      expect(stored()).toEqual(before);
    },
  );

  it("an accepted mission cannot be refused afterwards, and a refused one cannot be accepted", async () => {
    await port.accept("m1");
    expect(await port.refuse("m1", REASON)).toEqual(no("notOffered"));
    expect(statusOf("m1")).toBe("accepted");
    putMissions({ id: "m2" });
    await port.refuse("m2", REASON);
    expect(await port.accept("m2")).toEqual(no("notOffered"));
    expect(statusOf("m2")).toBe("refused");
  });
});

describe("mission port: expiry (mock server step)", () => {
  it("moves a proposed mission to expired at expires_at, and only then", async () => {
    putMissions({ id: "m1" });
    expect(await port.expireDue(T0 + 110_000 - 1)).toEqual([]);
    expect(statusOf("m1")).toBe("proposed");
    expect(await port.expireDue(T0 + 110_000)).toEqual(["m1"]);
    expect(statusOf("m1")).toBe("expired");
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

  it("an expired mission can no longer be accepted (expired) or shown as an offer", async () => {
    putMissions({ id: "m1" });
    await port.expireDue(T0 + 200_000);
    vi.setSystemTime(T0 - 1000); // even with a clock that went back
    expect(await port.accept("m1")).toEqual(no("expired", T0 - 1000));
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
    expect(Date.parse(result.mission.expiresAt ?? "") - Date.parse(result.mission.offeredAt)).toBe(
      MISSION_ACCEPT_DELAY_S * 1000,
    );
    expect((await port.offers(SAMI.id)).missions.map((m) => m.id)).toEqual([result.mission.id]);
  });

  it("the no-delay offer has expires_at null, stays an offer, and never expires", async () => {
    putMissions();
    const result = await devTool.sendTestOffer(SAMI.id, "noDelay");
    expect(result.ok && result.mission.expiresAt).toBeNull();
    vi.setSystemTime(T0 + 86_400_000);
    expect((await port.offers(SAMI.id)).missions).toHaveLength(1);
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

describe("mission port: arrived event (LIV-06)", () => {
  const event = {
    eventId: "44444444-4444-4444-8444-444444444444",
    occurredAt: new Date(T0).toISOString(),
  };

  it("LIV-06 an accepted mission becomes arrived, and a replay answers ok again", async () => {
    putMissions({ id: "m1", status: "accepted" });
    const first = await port.arrived("m1", event);
    expect(first.ok && first.mission.status).toBe("arrived");
    const again = await port.arrived("m1", event);
    expect(again.ok && again.mission.status).toBe("arrived");
  });

  it("LIV-06 a proposed mission cannot arrive: illegalMove, nothing written", async () => {
    putMissions({ id: "m1", status: "proposed" });
    expect(await port.arrived("m1", event)).toMatchObject({ ok: false, reason: "illegalMove" });
    expect((await port.list(SAMI.id)).missions[0]?.status).toBe("proposed");
  });

  it("LIV-06 an unknown mission is notFound", async () => {
    expect(await port.arrived("nope", event)).toMatchObject({ ok: false, reason: "notFound" });
  });
});
