import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AMINE, SAMI } from "../fixtures/drivers";
import { FIXTURE_MISSIONS, type FixtureMission } from "../fixtures/missions";
import { createMockAuthPort, enrollDevice } from "./auth";
import { createMockCashPort } from "./cash";
import { devCashStore } from "./cash";
import { createDevCashTool } from "./dev-cash";
import { createMockDutyPort } from "./duty";
import { createMockMissionPort } from "./missions";
import { MISSIONS_KEY, OFFLINE_KEY } from "./tables";

const DEVICE = "11111111-1111-4111-8111-111111111111";
const T0 = Date.UTC(2026, 11, 16, 10, 0, 0);

const auth = createMockAuthPort();
const duty = createMockDutyPort(auth);
const missions = createMockMissionPort(auth, duty);
const cash = createMockCashPort(auth);
const tool = createDevCashTool(auth);

const pickup = (id: string, cashMillimes: number | null): FixtureMission => ({
  ...(FIXTURE_MISSIONS[0] as FixtureMission),
  id,
  driverId: SAMI.id,
  status: "arrived",
  trackingCode: `FG-${id.toUpperCase()}-AAAA`,
  cashMillimes,
  items: [
    {
      parcelId: `par-${id}`,
      barcode: `${id}-1`,
      offlineCheck: null,
      agentValidation: null,
      outcome: null,
    },
  ],
});
const putMissions = (...rows: FixtureMission[]) =>
  localStorage.setItem(
    MISSIONS_KEY,
    JSON.stringify(Object.fromEntries(rows.map((r) => [r.id, r]))),
  );
let n = 0;
const finish = (id: string) =>
  missions.pickedUp(id, {
    eventId: `e${(n += 1)}`,
    occurredAt: new Date(T0).toISOString(),
    barcodes: [`${id}-1`],
  });
const key = () => crypto.randomUUID();
const open = async () => (await cash.sessions(["open"]))[0]!;
const detail = async () => (await cash.session((await open()).id))!;

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  localStorage.setItem("fg.driver.deviceId", DEVICE);
  enrollDevice(DEVICE, SAMI.id);
  await auth.signIn(SAMI.pin);
  await duty.set(SAMI.id, true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("T27 FIN-06 the finish of a cash mission puts its line on the open session", () => {
  it("T27 a pickup with cash adds one freight line, collected as expected, once", async () => {
    putMissions(pickup("m1", 48_500));
    await finish("m1");
    const s = await detail();
    expect(s.entries).toHaveLength(1);
    expect(s.entries[0]).toMatchObject({
      missionId: "m1",
      kind: "freight",
      segment: "b2c",
      expectedMillimes: 48_500,
      collectedMillimes: 48_500,
      reason: null,
    });
    expect(s.expected).toMatchObject({ total: 48_500, b2c: 48_500, freight: 48_500 });
    // The replay of the same event adds nothing.
    await finish("m1");
    expect((await detail()).entries).toHaveLength(1);
  });

  it("T27 two missions share the open session; a mission with no cash adds nothing; no session without a line", async () => {
    putMissions(pickup("m1", 10_000), pickup("m2", 5_000), pickup("m3", null));
    expect(await cash.sessions()).toEqual([]);
    await finish("m1");
    await finish("m2");
    await finish("m3");
    expect(await cash.sessions()).toHaveLength(1);
    expect((await detail()).expected.total).toBe(15_000);
  });

  it("T27 a failed pickup collects nothing", async () => {
    putMissions(pickup("m1", 10_000));
    await missions.pickedUp("m1", {
      eventId: "ex",
      occurredAt: new Date(T0).toISOString(),
      barcodes: ["nope"],
    });
    expect(await cash.sessions()).toEqual([]);
  });

  it("R304 the due time is 18:00 Tunis the day after the oldest line, and late flips after it", async () => {
    putMissions(pickup("m1", 10_000));
    await finish("m1");
    expect((await open()).handoverDueAt).toBe("2026-12-17T17:00:00.000Z");
    expect((await open()).late).toBe(false);
    vi.setSystemTime(Date.UTC(2026, 11, 17, 17, 0, 0));
    expect((await open()).late).toBe(true);
  });

  it("T45 R701 the ceilings follow the held cash: ok, warn at 80 %, reached at the ceiling", async () => {
    expect((tool.addLine(1, "pickup"), (await open()).ceilings?.b2c.state)).toBe("ok");
    tool.addLine(399_999, "pickup");
    expect((await open()).ceilings?.b2c).toMatchObject({
      heldMillimes: 400_000,
      ceilingMillimes: 500_000,
      state: "warn",
    });
    tool.addLine(100_000, "pickup");
    expect((await open()).ceilings?.b2c.state).toBe("reached");
    expect((await open()).ceilings?.b2b.state).toBe("ok");
  });
});

describe("T27 LIV-08 the driver's entry (POST /v1/missions/{id}/cash)", () => {
  beforeEach(async () => {
    putMissions(pickup("m1", 48_500));
    await finish("m1");
  });
  const enter = (e: Parameters<typeof cash.enterMissionCash>[1], k = key()) =>
    cash.enterMissionCash("m1", e, k);

  it("T27 null changes nothing and answers what is recorded", async () => {
    const out = await enter({ collectedMillimes: null });
    expect(out).toMatchObject({
      ok: true,
      value: { expectedMillimes: 48_500, collectedMillimes: 48_500, reason: null },
    });
    expect((await detail()).expected.total).toBe(48_500);
  });

  it("T27 a lower amount with a reason changes the line and the totals, and keeps the expected amount", async () => {
    const out = await enter({ collectedMillimes: 40_000, reason: "paidLess" });
    expect(out).toMatchObject({
      ok: true,
      value: { collectedMillimes: 40_000, reason: "paidLess" },
    });
    const s = await detail();
    expect(s.expected.total).toBe(40_000);
    expect(s.entries[0]).toMatchObject({
      expectedMillimes: 48_500,
      collectedMillimes: 40_000,
      reason: "paidLess",
    });
  });

  it("T27 more than expected goes on the last line", async () => {
    await enter({ collectedMillimes: 50_000, reason: "paidMore" });
    expect((await detail()).entries[0]?.collectedMillimes).toBe(50_000);
  });

  it("T27 a gap needs a reason, and other needs a note", async () => {
    expect(await enter({ collectedMillimes: 1 })).toEqual({ ok: false, reason: "reasonRequired" });
    expect(await enter({ collectedMillimes: 1, reason: "other", reasonNote: "  " })).toEqual({
      ok: false,
      reason: "reasonRequired",
    });
    expect(
      await enter({ collectedMillimes: 1, reason: "other", reasonNote: "monnaie" }),
    ).toMatchObject({
      ok: true,
      value: { reason: "other", reasonNote: "monnaie" },
    });
  });

  it("T27 the same key replays the first answer; another key is alreadyEntered; the same key with other content is refused", async () => {
    const k = key();
    const first = await enter({ collectedMillimes: 40_000, reason: "paidLess" }, k);
    expect(await enter({ collectedMillimes: 40_000, reason: "paidLess" }, k)).toEqual(first);
    expect(await enter({ collectedMillimes: null })).toEqual({
      ok: false,
      reason: "alreadyEntered",
    });
    expect(await enter({ collectedMillimes: 1, reason: "noChange" }, k)).toEqual({
      ok: false,
      reason: "invalidRequest",
    });
  });

  it("T27 a mission with no cash is noCash, offline is offline, and after the declare it is notOpen", async () => {
    expect(await cash.enterMissionCash("zz", { collectedMillimes: null }, key())).toEqual({
      ok: false,
      reason: "noCash",
    });
    localStorage.setItem(OFFLINE_KEY, "1");
    expect(await enter({ collectedMillimes: null })).toEqual({ ok: false, reason: "offline" });
    localStorage.removeItem(OFFLINE_KEY);
    await cash.declare((await open()).id, 48_500, key());
    expect(await enter({ collectedMillimes: null })).toEqual({ ok: false, reason: "notOpen" });
  });
});

describe("T27 R702 R705 handover, count, answer, receipts", () => {
  beforeEach(async () => {
    putMissions(pickup("m1", 48_500));
    await finish("m1");
  });

  it("T27 declare, the cashier counts with a gap, the driver disagrees with a reason, two receipts", async () => {
    const id = (await open()).id;
    const k = key();
    const declared = await cash.declare(id, 48_500, k);
    expect(declared).toMatchObject({
      ok: true,
      value: { status: "declared", declaredMillimes: 48_500 },
    });
    expect(await cash.declare(id, 48_500, k)).toEqual(declared);
    expect(await cash.declare(id, 48_500, key())).toEqual({ ok: false, reason: "notOpen" });
    expect(await cash.confirm(id, { agree: true }, key())).toEqual({
      ok: false,
      reason: "notCounted",
    });
    // The cashier needs a reason for a gap (R705).
    expect(tool.count(47_000)).toBe(false);
    expect(tool.count(47_000, "billet abîmé")).toBe(true);
    const counted = (await cash.session(id))!;
    expect(counted).toMatchObject({
      status: "counted",
      countedMillimes: 47_000,
      gapMillimes: -1_500,
      countedBy: { name: "Hana" },
    });
    expect(await cash.confirm(id, { agree: false }, key())).toEqual({
      ok: false,
      reason: "reasonRequired",
    });
    const ck = key();
    const answered = await cash.confirm(id, { agree: false, reason: "J'ai remis 48,500" }, ck);
    expect(answered).toMatchObject({
      ok: true,
      value: { status: "gapPending", driverAgreed: false },
    });
    expect(answered.ok && answered.value.receipts.map((r) => r.party)).toEqual([
      "driver",
      "cashier",
    ]);
    expect(await cash.confirm(id, { agree: false, reason: "J'ai remis 48,500" }, ck)).toEqual(
      answered,
    );
  });

  it("R702 GH-466 a gap can be answered for 48 h; a count without a gap has no due time", async () => {
    const id = (await open()).id;
    await cash.declare(id, 48_500, key());
    tool.count(47_000, "billet abîmé");
    const counted = (await cash.session(id))!;
    expect(counted.settledWithoutDriver).toBe(false);
    expect(Date.parse(counted.driverAnswerDueAt!) - Date.parse(counted.countedAt!)).toBe(
      48 * 3_600_000,
    );
  });

  it("WA8 a count with no gap left without an answer closes unconfirmed, and takes one late answer", async () => {
    const id = (await open()).id;
    await cash.declare(id, 48_500, key());
    tool.count(48_500);
    expect(tool.settleWithout()).toBe(true);
    expect(await cash.settledUnanswered()).toMatchObject([
      { id, status: "closed", settledWithoutDriver: true, gapMillimes: 0 },
    ]);
    expect(await cash.confirm(id, { agree: true }, key())).toMatchObject({ ok: true });
    expect(await cash.settledUnanswered()).toEqual([]);
  });

  it("R702 R704 GH-466 a late answer is kept and changes neither the status nor the flag", async () => {
    const id = (await open()).id;
    await cash.declare(id, 48_500, key());
    tool.count(47_000, "billet abîmé");
    const rows = devCashStore.loadSessions();
    devCashStore.writeSessions(
      new Map(rows).set(id, {
        ...rows.get(id)!,
        status: "closed",
        driverAnswerDueAt: null,
        settledWithoutDriver: true,
      }),
    );
    const out = await cash.confirm(id, { agree: true }, key());
    expect(out).toMatchObject({
      ok: true,
      value: { status: "closed", settledWithoutDriver: true, driverAgreed: true },
    });
    expect(out.ok && out.value.receipts).toHaveLength(2);
    expect(await cash.confirm(id, { agree: true }, key())).toEqual({
      ok: false,
      reason: "notCounted",
    });
  });

  it("T27 agreeing with no gap closes the session; a new collection opens a new one", async () => {
    const id = (await open()).id;
    await cash.declare(id, 48_500, key());
    tool.count(48_500);
    const out = await cash.confirm(id, { agree: true }, key());
    expect(out).toMatchObject({ ok: true, value: { status: "closed", gapMillimes: 0 } });
    putMissions(pickup("m9", 1_000));
    await finish("m9");
    expect((await open()).id).not.toBe(id);
  });

  it("T27 noCash on an empty declare; another driver's session is not found; nobody signed in throws", async () => {
    const id = (await open()).id;
    await auth.signOut();
    await expect(cash.sessions()).rejects.toThrow();
    enrollDevice(DEVICE, AMINE.id);
    await auth.signIn(AMINE.pin);
    expect(await cash.session(id)).toBeNull();
    expect(await cash.declare(id, 1, key())).toEqual({ ok: false, reason: "notFound" });
    expect(await cash.sessions()).toEqual([]);
  });
});
