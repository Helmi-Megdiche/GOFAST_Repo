import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  offlineFingerprint,
  MISSION_ACCEPT_DELAY_S,
  MISSION_NEXT,
  REFUSAL_REASON_MAX_LENGTH,
  type MissionStatus,
} from "@fastgo/domain";
import { AMINE, SAMI } from "../fixtures/drivers";
import {
  DELIVERY_ITERATIONS,
  DELIVERY_PARCEL_A,
  DELIVERY_PARCEL_B,
  DELIVERY_SALT,
  DELIVERY_SECRETS,
  FIXTURE_DELIVERY_COD,
  FIXTURE_MISSIONS,
  type FixtureMission,
} from "../fixtures/missions";
import { base64urlToBytes, proofKinds } from "../../delivery-proof";
import type { FailedParcel, ProofInput, ProofRequest } from "../ports";
import { createMockAuthPort, enrollDevice } from "./auth";
import { createDevOfferTool } from "./dev-offers";
import { createMockDutyPort } from "./duty";
import { R401_MAX_WRONG_CODES, createMockMissionPort } from "./missions";
import { MISSIONS_KEY, OFFLINE_KEY } from "./tables";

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

describe("mission port: pickup scan and failure (LIV-05, R502, T21)", () => {
  const items = [
    {
      parcelId: "p1",
      barcode: "FG-TEST-0001-1",
      offlineCheck: null,
      agentValidation: null,
      outcome: null,
    },
    {
      parcelId: "p2",
      barcode: "FG-TEST-0001-2",
      offlineCheck: null,
      agentValidation: null,
      outcome: null,
    },
  ];
  const ev = { eventId: "e1", occurredAt: new Date(T0).toISOString() };
  const photo = (type = "image/jpeg", size = 10) => new Blob([new Uint8Array(size)], { type });
  const arrivedPickup = () => putMissions({ id: "m1", status: "arrived", kind: "pickup", items });

  it("LIV-10 with the dev switch, arrived, pickedUp and pickupFailed answer offline and write nothing", async () => {
    arrivedPickup();
    const before = stored();
    localStorage.setItem(OFFLINE_KEY, "1");
    const ev = { eventId: "e1", occurredAt: new Date(T0).toISOString() };
    expect(await port.arrived("m1", ev)).toEqual(no("offline"));
    expect(await port.pickedUp("m1", { ...ev, barcodes: [items[0]!.barcode] })).toEqual(
      no("offline"),
    );
    expect(
      await port.pickupFailed("m1", { ...ev, reasonCode: "recipientAbsent", photoId: "p" }),
    ).toEqual(no("offline"));
    expect(stored()).toBe(before);
  });

  it("LIV-05 T21 pickedUp finishes an arrived pickup, keeps the scanned barcodes and replays by event id", async () => {
    arrivedPickup();
    const first = await port.pickedUp("m1", { ...ev, barcodes: [items[0]!.barcode] });
    expect(first.ok && first.mission.status).toBe("finished");
    expect(rowOf("m1")).toMatchObject({ status: "finished", taken: [items[0]!.barcode] });
    const before = stored();
    expect(await port.pickedUp("m1", { ...ev, barcodes: [items[0]!.barcode] })).toMatchObject({
      ok: true,
    });
    expect(stored()).toBe(before);
    // another event id on a finished mission: the move is refused
    expect(
      await port.pickedUp("m1", { ...ev, eventId: "e2", barcodes: [items[0]!.barcode] }),
    ).toMatchObject({
      ok: false,
      reason: "illegalMove",
    });
  });

  it("LIV-05 T21 RV-28 an event id reused for another type, time or mission is eventReused, like the contract", async () => {
    putMissions(
      { id: "m1", status: "arrived", kind: "pickup", items },
      { id: "m2", status: "arrived", kind: "pickup", items },
    );
    expect(await port.pickedUp("m1", { ...ev, barcodes: [items[0]!.barcode] })).toMatchObject({
      ok: true,
    });
    const before = stored();
    // same id, other type
    const up = await port.uploadPhoto("m1", photo(), "k1");
    const photoId = up.ok ? up.photoId : "";
    expect(
      await port.pickupFailed("m1", { ...ev, reasonCode: "recipientAbsent", photoId }),
    ).toMatchObject({ ok: false, reason: "eventReused" });
    // same id, other occurred_at
    expect(
      await port.pickedUp("m1", {
        ...ev,
        occurredAt: new Date(T0 + 1000).toISOString(),
        barcodes: [items[0]!.barcode],
      }),
    ).toMatchObject({ ok: false, reason: "eventReused" });
    // same id, another mission
    expect(await port.pickedUp("m2", { ...ev, barcodes: [items[0]!.barcode] })).toMatchObject({
      ok: false,
      reason: "eventReused",
    });
    expect(stored()).toBe(before);
  });

  it("LIV-05 T21 RV-28 event ids are scoped per driver: another driver's use of the same id is not eventReused", async () => {
    putMissions({ id: "m1", status: "arrived", kind: "pickup", items }, {
      id: "m9",
      driverId: AMINE.id,
      status: "finished",
      kind: "pickup",
      items,
      endEventId: "e1",
      endEventType: "pickedUp",
      endEventAt: ev.occurredAt,
    } as Partial<FixtureMission>);
    expect(await port.pickedUp("m1", { ...ev, barcodes: [items[0]!.barcode] })).toMatchObject({
      ok: true,
    });
  });

  it("LIV-05 T21 a never-accepted mission is illegalMove before the replay check, like the contract", async () => {
    putMissions({
      id: "m1",
      status: "proposed",
      kind: "pickup",
      items,
      endEventId: "e1",
      endEventType: "pickedUp",
      endEventAt: ev.occurredAt,
    } as Partial<FixtureMission>);
    expect(await port.pickedUp("m1", { ...ev, barcodes: [items[0]!.barcode] })).toMatchObject({
      ok: false,
      reason: "illegalMove",
    });
  });

  it("LIV-05 T21 an unknown barcode, or none, is refused and nothing is written", async () => {
    arrivedPickup();
    const before = stored();
    expect(await port.pickedUp("m1", { ...ev, barcodes: ["FG-X"] })).toMatchObject({
      ok: false,
      reason: "unknownBarcode",
    });
    expect(await port.pickedUp("m1", { ...ev, barcodes: [] })).toMatchObject({
      ok: false,
      reason: "unknownBarcode",
    });
    expect(stored()).toBe(before);
  });

  it.each(["proposed", "accepted"] as const)(
    "LIV-05 pickedUp on a %s mission, or on a delivery mission, is illegalMove",
    async (status) => {
      putMissions(
        { id: "m1", status, items },
        { id: "m2", status: "arrived", kind: "delivery", items },
      );
      expect(await port.pickedUp("m1", { ...ev, barcodes: [items[0]!.barcode] })).toMatchObject({
        reason: "illegalMove",
      });
      expect(await port.pickedUp("m2", { ...ev, barcodes: [items[0]!.barcode] })).toMatchObject({
        reason: "illegalMove",
      });
    },
  );

  it("LIV-05 another driver's mission is notFound", async () => {
    putMissions({ id: "m1", status: "arrived", items, driverId: "someone-else" });
    expect(await port.pickedUp("m1", { ...ev, barcodes: ["FG-TEST-0001-1"] })).toMatchObject({
      reason: "notFound",
    });
  });

  it("R502 T21 a pickup failure with a photo finishes the mission; the photo is single use", async () => {
    arrivedPickup();
    const up = await port.uploadPhoto("m1", photo(), "k1");
    expect(up.ok).toBe(true);
    const photoId = up.ok ? up.photoId : "";
    const failure = { ...ev, reasonCode: "recipientAbsent" as const, photoId };
    const done = await port.pickupFailed("m1", failure);
    expect(done.ok && done.mission.status).toBe("finished");
    // replay by event id
    expect(await port.pickupFailed("m1", failure)).toMatchObject({ ok: true });
    // the photo cannot serve a second mission
    putMissions({ id: "m1", status: "arrived", kind: "pickup", items });
    expect(await port.pickupFailed("m1", { ...failure, eventId: "e9" })).toMatchObject({
      ok: false,
      reason: "photoUsed",
    });
  });

  it("R502 other needs a note, a photo of another mission or an unknown one is refused", async () => {
    putMissions(
      { id: "m1", status: "arrived", kind: "pickup", items },
      { id: "m2", status: "arrived", kind: "pickup", items },
    );
    const up = await port.uploadPhoto("m2", photo(), "k2");
    const photoId = up.ok ? up.photoId : "";
    expect(
      await port.pickupFailed("m1", { ...ev, reasonCode: "other", reasonNote: "  ", photoId }),
    ).toMatchObject({ reason: "reasonNoteRequired" });
    expect(
      await port.pickupFailed("m1", {
        ...ev,
        reasonCode: "other",
        reasonNote: "Portail fermé",
        photoId,
      }),
    ).toMatchObject({ reason: "photoUsed" });
    expect(
      await port.pickupFailed("m1", {
        ...ev,
        reasonCode: "other",
        reasonNote: "x",
        photoId: "nope",
      }),
    ).toMatchObject({ reason: "photoUsed" });
    expect(statusOf("m1")).toBe("arrived");
  });

  it("R502 a failure needs the mission arrived", async () => {
    putMissions({ id: "m1", status: "accepted", kind: "pickup", items });
    const up = await port.uploadPhoto("m1", photo(), "k1");
    expect(
      await port.pickupFailed("m1", {
        ...ev,
        reasonCode: "recipientAbsent",
        photoId: up.ok ? up.photoId : "",
      }),
    ).toMatchObject({ reason: "illegalMove" });
  });

  it("R502 uploadPhoto: replay by key, type and size limits, mission states", async () => {
    putMissions(
      { id: "m1", status: "arrived", kind: "pickup", items },
      { id: "m2", status: "finished", kind: "pickup", items },
      { id: "m3", status: "proposed", kind: "pickup", items },
    );
    const a = await port.uploadPhoto("m1", photo(), "k1");
    const b = await port.uploadPhoto("m1", photo(), "k1");
    expect(a.ok && b.ok && a.photoId === b.photoId).toBe(true);
    expect(await port.uploadPhoto("m1", photo("image/gif"), "k2")).toEqual({
      ok: false,
      reason: "invalidPhoto",
    });
    expect(await port.uploadPhoto("m1", photo("image/jpeg", 5 * 1024 * 1024 + 1), "k3")).toEqual({
      ok: false,
      reason: "invalidPhoto",
    });
    expect(await port.uploadPhoto("m2", photo(), "k4")).toEqual({
      ok: false,
      reason: "missionEnded",
    });
    expect(await port.uploadPhoto("m3", photo(), "k5")).toEqual({
      ok: false,
      reason: "illegalMove",
    });
    expect(await port.uploadPhoto("zz", photo(), "k6")).toEqual({ ok: false, reason: "notFound" });
    // the file is checked before the mission, like the contract (400 before 404)
    expect(await port.uploadPhoto("zz", photo("text/plain"), "k7")).toEqual({
      ok: false,
      reason: "invalidPhoto",
    });
  });

  it("LIV-05 an offer shows no parcels, an accepted mission does", async () => {
    putMissions({ id: "m1", status: "proposed", items }, { id: "m2", status: "accepted", items });
    const list = (await port.list(SAMI.id)).missions;
    expect(list.find((m) => m.id === "m1")?.items).toEqual([]);
    expect(list.find((m) => m.id === "m2")?.items).toEqual(items);
  });
});

describe("mission port: delivery proof and failed delivery (LIV-06, LIV-07, R401, R402, T15, T16, T18)", () => {
  const A = DELIVERY_PARCEL_A;
  const B = DELIVERY_PARCEL_B;
  const items = [
    {
      parcelId: A,
      barcode: "FG-TEST-0002-1",
      offlineCheck: null,
      agentValidation: null,
      outcome: null,
    },
    {
      parcelId: B,
      barcode: "FG-TEST-0002-2",
      offlineCheck: null,
      agentValidation: null,
      outcome: null,
    },
  ];
  const at = new Date(T0 - 1000).toISOString();
  let n = 0;
  const req = (proof: ProofInput, extra: Partial<ProofRequest> = {}): ProofRequest => ({
    eventId: `ev-${++n}`,
    occurredAt: at,
    clientSentAt: new Date(T0).toISOString(),
    proof,
    ...extra,
  });
  const code = (c: string, offline = false, failed = 0): ProofInput => ({
    kind: "code",
    code: c,
    checkedOffline: offline,
    offlineFailedAttempts: failed,
  });
  const POS = { lat: 36.8, lng: 10.18, accuracyM: 10 };
  const arrived = (extra: Partial<FixtureMission> = {}) =>
    putMissions({ id: "d1", kind: "delivery", status: "arrived", items, ...extra });
  const photo = async (key = `k${++n}`) => {
    const up = await port.uploadPhoto(
      "d1",
      new Blob([new Uint8Array(5)], { type: "image/jpeg" }),
      key,
    );
    return up.ok ? up.photoId : "";
  };
  const parcelsOf = (id: string) =>
    (rowOf(id)?.deliveryParcels ?? {}) as Record<
      string,
      { status: string; wrong: number; gated: boolean }
    >;

  it("R402 the fixture fingerprints are the PBKDF2 ones and the delivery missions expose the offline check only while accepted or arrived", async () => {
    for (const [parcelId, secret] of Object.entries(DELIVERY_SECRETS))
      expect(
        await offlineFingerprint(
          secret.code,
          base64urlToBytes(DELIVERY_SALT)!,
          parcelId,
          DELIVERY_ITERATIONS,
        ),
      ).toBe(secret.fingerprint);
    putMissions({ id: "d1", kind: "delivery", status: "accepted", items });
    const read = await port.list(SAMI.id);
    expect(read.missions[0]!.items[0]!.offlineCheck).toMatchObject({
      alg: "pbkdf2-sha256-t8",
      iterations: DELIVERY_ITERATIONS,
      fingerprint: "d8",
      maxAttempts: R401_MAX_WRONG_CODES,
    });
    putMissions({ id: "d1", kind: "pickup", status: "accepted", items });
    expect((await port.list(SAMI.id)).missions[0]!.items[0]!.offlineCheck).toBeNull();
    // the stored table never holds the check
    expect(stored()).not.toContain("pbkdf2");
  });

  it("T15 R401 a right code hands the parcel over and the mission finishes when every parcel is settled", async () => {
    arrived();
    const first = await port.submitProof("d1", A, req(code("4821")));
    expect(first).toMatchObject({
      ok: true,
      status: "verified",
      reason: null,
      missionStatus: "arrived",
    });
    expect(parcelsOf("d1")[A]!.status).toBe("handed_over");
    const second = await port.submitProof("d1", B, req(code("7306")));
    expect(second).toMatchObject({ ok: true, status: "verified", missionStatus: "finished" });
    expect(statusOf("d1")).toBe("finished");
  });

  it("LIV-06 #480 each parcel of a delivery says what was done with it; null while to hand over", async () => {
    arrived();
    const outcomes = async () =>
      (await port.list(SAMI.id)).missions[0]!.items.map((i) => i.outcome);
    expect(await outcomes()).toEqual([null, null]);
    await port.submitProof("d1", A, req(code("4821")));
    expect(await outcomes()).toEqual(["delivered", null]);
  });

  it("T15 R401 a wrong code online is codeInvalid with the attempts left, then agentRequired at the limit (provisional 5)", async () => {
    arrived();
    for (let i = 1; i < R401_MAX_WRONG_CODES; i++)
      expect(await port.submitProof("d1", A, req(code("0000")))).toMatchObject({
        ok: false,
        reason: "codeInvalid",
        attemptsLeft: R401_MAX_WRONG_CODES - i,
      });
    expect(await port.submitProof("d1", A, req(code("0000")))).toMatchObject({
      ok: false,
      reason: "agentRequired",
    });
    // gated: even the right code answers agentRequired, nothing is handed over
    expect(await port.submitProof("d1", A, req(code("4821")))).toMatchObject({
      reason: "agentRequired",
    });
    expect(parcelsOf("d1")[A]!.status).toBe("in_transit");
    // the other parcel is not affected
    expect(await port.submitProof("d1", B, req(code("7306")))).toMatchObject({ ok: true });
  });

  it("T16 R401 R402 an offline proof the server refuses is 200 rejected codeInvalid and closes the gate", async () => {
    arrived();
    expect(await port.submitProof("d1", A, req(code("0000", true, 1)))).toMatchObject({
      ok: true,
      status: "rejected",
      reason: "codeInvalid",
      missionStatus: "arrived",
    });
    expect(parcelsOf("d1")[A]).toMatchObject({ status: "in_transit", gated: true, wrong: 2 });
    expect(await port.submitProof("d1", A, req(code("4821")))).toMatchObject({
      reason: "agentRequired",
    });
    // the offline check is gone on the next read
    expect((await port.list(SAMI.id)).missions[0]!.items[0]!.offlineCheck).toBeNull();
  });

  it("T16 an offline right code is verified, and the phone's reported wrongs are added to the count", async () => {
    arrived();
    expect(await port.submitProof("d1", A, req(code("4821", true, 2)))).toMatchObject({
      ok: true,
      status: "verified",
    });
    expect(parcelsOf("d1")[A]).toMatchObject({ status: "handed_over", wrong: 2 });
    // reported wrongs at the limit are a tampered app: rejected, gate closed, even with the right code
    expect(
      await port.submitProof("d1", B, req(code("7306", true, R401_MAX_WRONG_CODES))),
    ).toMatchObject({ ok: true, status: "rejected", reason: "codeInvalid" });
  });

  it("T16 a replay by event id answers the first verdict and writes nothing; another use of the id is eventReused", async () => {
    arrived();
    const r = req(code("0000"));
    const first = await port.submitProof("d1", A, r);
    const before = stored();
    expect(await port.submitProof("d1", A, r)).toEqual(first);
    expect(stored()).toBe(before);
    expect(
      await port.submitProof("d1", A, { ...r, occurredAt: new Date(T0 - 5).toISOString() }),
    ).toMatchObject({
      reason: "eventReused",
    });
    expect(await port.submitProof("d1", B, r)).toMatchObject({ reason: "eventReused" });
  });

  it("LIV-07 a kind the level does not take is proofKindNotAllowed; a photo needs the position", async () => {
    arrived({ proofLevel: "codeOrAgentPhoneWithSignatureAndPhoto" });
    const id = await photo();
    expect(
      await port.submitProof("d1", A, req({ kind: "photo", photoId: id }, { position: POS })),
    ).toMatchObject({
      reason: "proofKindNotAllowed",
    });
    arrived({ proofLevel: "codeOrSignatureAndPhoto" });
    expect(
      await port.submitProof("d1", A, req({ kind: "photo", photoId: id }, { position: POS })),
    ).toMatchObject({
      reason: "proofKindNotAllowed",
    });
    arrived({ proofLevel: "codeOrPhotoWithPosition" });
    const p = await photo();
    expect(await port.submitProof("d1", A, req({ kind: "photo", photoId: p }))).toMatchObject({
      reason: "positionRequired",
    });
  });

  it("LIV-07 a photo proof with a position hands the parcel over, uses the photo once, and the same photo twice is photoUsed", async () => {
    arrived({ proofLevel: "codeOrPhotoWithPosition" });
    const p1 = await photo();
    expect(
      await port.submitProof("d1", A, req({ kind: "photo", photoId: p1 }, { position: POS })),
    ).toMatchObject({
      ok: true,
      status: "verified",
    });
    expect(
      await port.submitProof("d1", B, req({ kind: "photo", photoId: p1 }, { position: POS })),
    ).toMatchObject({
      reason: "photoUsed",
    });
    const s = await photo();
    const p2 = await photo();
    expect(
      await port.submitProof(
        "d1",
        B,
        req({ kind: "signatureAndPhoto", signaturePhotoId: s, photoId: s }),
      ),
    ).toMatchObject({ reason: "photoUsed" });
    expect(
      await port.submitProof(
        "d1",
        B,
        req({ kind: "signatureAndPhoto", signaturePhotoId: s, photoId: p2 }),
      ),
    ).toMatchObject({ ok: true, status: "verified", missionStatus: "finished" });
    expect(
      await port.submitProof("d1", A, req({ kind: "photo", photoId: "nope" }, { position: POS })),
    ).toMatchObject({
      reason: "photoUsed",
    });
  });

  it("LIV-06 refusals: not the driver's, unknown parcel, mission not arrived, parcel already settled, future time, bad code shape", async () => {
    arrived();
    expect(await port.submitProof("d1", "unknown", req(code("4821")))).toMatchObject({
      reason: "notFound",
    });
    expect(await port.submitProof("nope", A, req(code("4821")))).toMatchObject({
      reason: "notFound",
    });
    expect(
      await port.submitProof(
        "d1",
        A,
        req(code("4821"), { occurredAt: new Date(T0 + 60_000).toISOString() }),
      ),
    ).toMatchObject({ reason: "invalidTime" });
    expect(await port.submitProof("d1", A, req(code("48")))).toMatchObject({
      reason: "invalidRequest",
    });
    putMissions({ id: "d1", kind: "delivery", status: "accepted", items });
    expect(await port.submitProof("d1", A, req(code("4821")))).toMatchObject({
      reason: "illegalMove",
    });
    arrived();
    await port.submitProof("d1", A, req(code("4821")));
    expect(await port.submitProof("d1", A, req(code("4821")))).toMatchObject({
      reason: "illegalMove",
    });
    // another driver's delivery
    putMissions({ id: "d1", kind: "delivery", status: "arrived", items, driverId: AMINE.id });
    expect(await port.submitProof("d1", A, req(code("4821")))).toMatchObject({
      reason: "notFound",
    });
  });

  it("T16 the offline switch makes proofs and failed deliveries offline and uploads unavailable and writes nothing", async () => {
    arrived();
    const before = stored();
    localStorage.setItem(OFFLINE_KEY, "1");
    expect(await port.submitProof("d1", A, req(code("4821")))).toMatchObject({
      reason: "offline",
    });
    expect(
      await port.uploadPhoto("d1", new Blob([new Uint8Array(5)], { type: "image/jpeg" }), "kk"),
    ).toEqual({ ok: false, reason: "unavailable", offline: true });
    expect(
      await port.deliveryFailed("d1", { eventId: "x", occurredAt: at, parcels: [] }),
    ).toMatchObject({ ok: false, reason: "offline" });
    expect(stored()).toBe(before);
    localStorage.removeItem(OFFLINE_KEY);
    expect(await port.submitProof("d1", A, req(code("4821")))).toMatchObject({ ok: true });
  });

  const fail = (id: string, over: Partial<FailedParcel> = {}): FailedParcel => ({
    parcelId: id,
    reasonCode: "recipientAbsent",
    photoId: "",
    offlineFailedAttempts: 0,
    ...over,
  });

  it("T18 R502 deliveryFailed needs a reason, one photo per parcel; settled parcels finish the mission", async () => {
    arrived();
    const ev = { eventId: "f1", occurredAt: at };
    const p1 = await photo();
    const p2 = await photo();
    expect(
      await port.deliveryFailed("d1", {
        ...ev,
        parcels: [fail(A, { photoId: p1, reasonCode: "other" })],
      }),
    ).toMatchObject({ ok: false, reason: "reasonNoteRequired" });
    expect(
      await port.deliveryFailed("d1", {
        ...ev,
        parcels: [fail(A, { photoId: p1 }), fail(B, { photoId: p1 })],
      }),
    ).toMatchObject({ ok: false, reason: "photoUsed" });
    expect(
      await port.deliveryFailed("d1", { ...ev, parcels: [fail("zzz", { photoId: p1 })] }),
    ).toMatchObject({
      reason: "unknownParcel",
    });
    expect(await port.deliveryFailed("d1", { ...ev, parcels: [] })).toMatchObject({
      reason: "invalidRequest",
    });
    const one = await port.deliveryFailed("d1", {
      ...ev,
      parcels: [fail(A, { photoId: p1, offlineFailedAttempts: 1 })],
    });
    expect(one).toMatchObject({ ok: true, mission: { status: "arrived" } });
    expect(parcelsOf("d1")[A]).toMatchObject({ status: "delivery_failed", wrong: 1 });
    // replay by event; same id for another thing is eventReused
    const before = stored();
    expect(
      await port.deliveryFailed("d1", { ...ev, parcels: [fail(A, { photoId: p1 })] }),
    ).toMatchObject({ ok: true });
    expect(stored()).toBe(before);
    expect(
      await port.deliveryFailed("d1", {
        eventId: "f1",
        occurredAt: new Date(T0 - 7).toISOString(),
        parcels: [fail(B, { photoId: p2 })],
      }),
    ).toMatchObject({ reason: "eventReused" });
    // a parcel already failed: parcelState
    expect(
      await port.deliveryFailed("d1", {
        eventId: "f2",
        occurredAt: at,
        parcels: [fail(A, { photoId: p2 })],
      }),
    ).toMatchObject({ reason: "parcelState" });
    const done = await port.deliveryFailed("d1", {
      eventId: "f3",
      occurredAt: at,
      parcels: [fail(B, { photoId: p2 })],
    });
    expect(done).toMatchObject({ ok: true, mission: { status: "finished" } });
  });

  it("T18 deliveryFailed refuses a mission that is not an arrived delivery", async () => {
    putMissions({ id: "d1", kind: "delivery", status: "accepted", items });
    const p = { eventId: "f1", occurredAt: at, parcels: [fail(A, { photoId: "x" })] };
    expect(await port.deliveryFailed("d1", p)).toMatchObject({ reason: "illegalMove" });
    putMissions({ id: "d1", kind: "pickup", status: "arrived", items });
    expect(await port.deliveryFailed("d1", p)).toMatchObject({ reason: "illegalMove" });
    expect(await port.deliveryFailed("nope", p)).toMatchObject({ reason: "notFound" });
  });

  it("LIV-06 the cash-on-delivery fixture takes the code only, and the seeded mis-2 is a photo-level delivery with 2 parcels", async () => {
    expect(FIXTURE_DELIVERY_COD.cashMillimes).toBe(48_500);
    expect(proofKinds(FIXTURE_DELIVERY_COD.proofLevel)).toEqual(["code"]);
    const mis2 = FIXTURE_MISSIONS.find((m) => m.id === "mis-2")!;
    expect(mis2.items.map((i) => i.parcelId)).toEqual([A, B]);
    expect(proofKinds(mis2.proofLevel)).toContain("photo");
  });
});

describe("mission port: an agent validates by phone (LIV-07, R401, T15)", () => {
  const A = DELIVERY_PARCEL_A;
  const at = new Date(T0 - 1000).toISOString();
  let n = 0;
  const arrived = (proofLevel: FixtureMission["proofLevel"]) =>
    putMissions({
      id: "d1",
      kind: "delivery",
      status: "arrived",
      proofLevel,
      items: [
        { parcelId: A, barcode: "B", offlineCheck: null, agentValidation: null, outcome: null },
      ],
    });
  const photo = async () => {
    const up = await port.uploadPhoto(
      "d1",
      new Blob([new Uint8Array(5)], { type: "image/jpeg" }),
      `agent-${++n}`,
    );
    return up.ok ? up.photoId : "";
  };
  const send = (proof: ProofInput, extra: Partial<ProofRequest> = {}) =>
    port.submitProof("d1", A, {
      eventId: `agent-ev-${++n}`,
      occurredAt: at,
      clientSentAt: at,
      proof,
      ...extra,
    });
  const signed = async () =>
    send({ kind: "signatureAndPhoto", signaturePhotoId: await photo(), photoId: await photo() });
  const code = (c: string): ProofInput => ({
    kind: "code",
    code: c,
    checkedOffline: false,
    offlineFailedAttempts: 0,
  });
  const item = async () => (await port.list(SAMI.id)).missions[0]!.items[0]!;

  it("T15 at the COD level signature and photo pass only once the agent validated (second read after the ask)", async () => {
    arrived("codeOrAgentPhoneWithSignatureAndPhoto");
    expect(await signed()).toMatchObject({ reason: "proofKindNotAllowed" });
    const asked = await port.requestAgentValidation("d1", A);
    expect(asked).toMatchObject({ ok: true, validation: { validatedAt: null } });
    expect((await item()).agentValidation?.validatedAt).toBeNull();
    expect(await signed()).toMatchObject({ reason: "proofKindNotAllowed" });
    expect((await item()).agentValidation?.validatedAt).toEqual(expect.any(String));
    // asking again answers the first request
    expect(await port.requestAgentValidation("d1", A)).toMatchObject({
      validation: { requestedAt: asked.ok ? asked.validation.requestedAt : "" },
    });
    expect(
      await send(
        { kind: "photo", photoId: await photo() },
        { position: { lat: 1, lng: 1, accuracyM: 1 } },
      ),
    ).toMatchObject({ reason: "proofKindNotAllowed" });
    expect(await signed()).toMatchObject({ ok: true, status: "verified" });
  });

  it("T15 behind the R401 gate only a validated signature and photo pass: never a photo, never a code", async () => {
    arrived("codeOrPhotoWithPosition");
    for (let i = 0; i < R401_MAX_WRONG_CODES; i += 1) await send(code("0000"));
    expect(await signed()).toMatchObject({ reason: "agentRequired" });
    expect(await port.requestAgentValidation("d1", A)).toMatchObject({ ok: true });
    await item();
    await item();
    expect(await send(code("4821"))).toMatchObject({ reason: "agentRequired" });
    expect(
      await send(
        { kind: "photo", photoId: await photo() },
        { position: { lat: 1, lng: 1, accuracyM: 1 } },
      ),
    ).toMatchObject({ reason: "agentRequired" });
    expect(await signed()).toMatchObject({ ok: true, status: "verified" });
  });

  it.each(["signature", "code"] as const)(
    "T15 a validated parcel already handed over by %s answers a new signature and photo with the state, as the server does",
    async (first) => {
      putMissions({
        id: "d1",
        kind: "delivery",
        status: "arrived",
        proofLevel: "codeOrAgentPhoneWithSignatureAndPhoto",
        items: [A, "other"].map((parcelId) => ({
          parcelId,
          barcode: "B",
          offlineCheck: null,
          agentValidation: null,
          outcome: null,
        })),
      });
      await port.requestAgentValidation("d1", A);
      await item();
      await item();
      expect(first === "code" ? await send(code("4821")) : await signed()).toMatchObject({
        ok: true,
        status: "verified",
        missionStatus: "arrived",
      });
      expect(await signed()).toMatchObject({
        ok: true,
        status: "rejected",
        reason: "missionEnded",
        missionStatus: "arrived",
      });
    },
  );

  it("T15 R401 every level may ask with the gate open; no ask before the arrival or without network", async () => {
    arrived("codeOrPhotoWithPosition");
    expect(await port.requestAgentValidation("d1", A)).toMatchObject({ ok: true });
    putMissions({
      id: "d1",
      kind: "delivery",
      status: "accepted",
      proofLevel: "codeOrAgentPhoneWithSignatureAndPhoto",
      items: [
        { parcelId: A, barcode: "B", offlineCheck: null, agentValidation: null, outcome: null },
      ],
    });
    expect(await port.requestAgentValidation("d1", A)).toMatchObject({ reason: "illegalMove" });
    localStorage.setItem("fg.driver.mock.offline", "1");
    expect(await port.requestAgentValidation("d1", A)).toMatchObject({ reason: "offline" });
  });
});
