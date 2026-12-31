import { describe, expect, it } from "vitest";
import { ApiError } from "../http/errors.ts";
import { dispatchErrorOf } from "./dispatch.repo.ts";
import type { Actor } from "../http/session.ts";
import {
  DispatchService,
  type DispatchPort,
  type LockedAssign,
  type LockedReschedule,
  type LockedLoss,
  type LockedMission,
  type LockedParcel,
  type LossDeclarationOut,
} from "./dispatch.service.ts";

// GH-26 R1: the decisions of the loss routes, under the lock, with a port that records what would be written.

const ops = (id: string): Actor => ({ userId: id, accountId: id, role: "operations" });
const decl = (over: Partial<LossDeclarationOut> = {}): LossDeclarationOut => ({
  id: "d1",
  parcel_id: "p1",
  order_id: "o1",
  declared_by: "u-declarer",
  declared_at: "2026-12-30T10:00:00.000Z",
  reason: "introuvable",
  validated_by: null,
  validated_at: null,
  ...over,
});
const locked = (over: Partial<LockedParcel> = {}): LockedParcel => ({
  orderId: "o1",
  orderStatus: "in_transit",
  parcelStatus: "in_transit",
  attempts: 1,
  attemptsMax: 2,
  parcels: [
    { id: "p1", status: "in_transit" },
    { id: "p2", status: "in_transit" },
  ],
  openDeclaration: null,
  pickupOpen: false,
  toRecover: false,
  weightDeclaredG: 800,
  weightMeasuredG: null,
  ...over,
});

/** A port that hands `facts` to the decision and records what the repo would then write. */
function port(facts: LockedParcel | LockedLoss) {
  const writes: unknown[] = [];
  const p: DispatchPort = {
    async decidePickupFee() {
      throw new Error("not under test");
    },
    async declareLoss(_actor, _parcel, decide) {
      const d = decide(facts);
      if (d.kind === "replay") return { declaration: d.declaration, created: false };
      writes.push(d);
      return { declaration: decl(), created: true };
    },
    async validateLoss(_actor, _id, decide) {
      const d = decide(facts as LockedLoss);
      if (d.kind === "replay") return d.declaration;
      writes.push(d);
      return decl({ validated_by: "x", validated_at: "2026-12-30T11:00:00.000Z" });
    },
    async validateDelivery() {
      throw new Error("not under test");
    },
    async weighParcel(_actor, id, decide) {
      const d = decide({
        ...(facts as LockedParcel),
        tolerance: { flatG: 500, flatUpToG: 5000, percent: 10 },
      });
      if (d.kind === "replay") return d.parcel;
      writes.push(d);
      return {
        id,
        order_id: "o1",
        weight_declared_g: 800,
        weight_measured_g: d.weightG,
        over_tolerance: d.over,
      };
    },
    async moveParcel(_actor, id, decide) {
      const d = decide(facts);
      if (d.kind === "replay") return d.parcel;
      writes.push(d);
      return {
        id,
        order_id: "o1",
        status: d.kind === "handBack" ? "returned" : d.kind === "recover" ? "returning" : d.to,
        attempts: 1,
      };
    },
    async assignMission() {
      throw new Error("not under test");
    },
    async unassignMission() {
      throw new Error("not under test");
    },
    async rescheduleOrder() {
      throw new Error("not under test");
    },
  };
  return { service: new DispatchService({ port: p }), writes };
}
const reasonOf = async (work: Promise<unknown>) => {
  const e = await work.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ApiError);
  const a = e as ApiError;
  return [a.code, a.fields[0]?.name, a.fields[0]?.reason];
};

describe("GH-26 R1: declare a loss (DR11)", () => {
  it("a parcel on the road, `from` matching: the declaration is written with the state it was decided on", async () => {
    const { service, writes } = port(locked());
    const r = await service.declareLoss(ops("u1"), "p1", {
      from: "in_transit",
      reason: "introuvable",
    });
    expect(r.created).toBe(true);
    expect(writes).toEqual([
      { kind: "declare", expectedStatus: "in_transit", reason: "introuvable" },
    ]);
  });

  it("`from` that is not the parcel's state: 409 staleFrom, nothing written (RV-25)", async () => {
    const { service, writes } = port(locked({ parcelStatus: "at_depot" }));
    expect(
      await reasonOf(service.declareLoss(ops("u1"), "p1", { from: "in_transit", reason: "x" })),
    ).toEqual(["STATE_CONFLICT", "from", "staleFrom"]);
    expect(writes).toEqual([]);
  });

  it("a state the domain has no `lost` from (to_collect, handed_over, canceled, lost...): 409 notLostable, nothing written", async () => {
    for (const status of ["to_collect", "handed_over", "returned", "canceled", "lost"] as const) {
      const { service, writes } = port(locked({ parcelStatus: status }));
      expect(
        await reasonOf(service.declareLoss(ops("u1"), "p1", { from: status, reason: "x" })),
      ).toEqual(["STATE_CONFLICT", "from", "notLostable"]);
      expect(writes).toEqual([]);
    }
  });

  it("an open declaration: the same person gets it back (replay by state, no write); someone else: 409 alreadyDeclared", async () => {
    const open = decl({ declared_by: "u1" });
    const same = port(locked({ openDeclaration: open }));
    expect(
      await same.service.declareLoss(ops("u1"), "p1", { from: "in_transit", reason: "x" }),
    ).toEqual({
      declaration: open,
      created: false,
    });
    expect(same.writes).toEqual([]);
    const other = port(locked({ openDeclaration: open }));
    expect(
      await reasonOf(
        other.service.declareLoss(ops("u2"), "p1", { from: "in_transit", reason: "x" }),
      ),
    ).toEqual(["STATE_CONFLICT", "parcel", "alreadyDeclared"]);
    expect(other.writes).toEqual([]);
  });
});

describe("GH-26 R1: validate a loss (DR11, technique-api.md:65)", () => {
  const facts = (over: Partial<LockedLoss> = {}): LockedLoss => ({
    ...locked(),
    declaration: decl(),
    ...over,
  });

  it("R1: the declarer validating answers 403 SAME_ACTOR before anything else, even with a stale `from`", async () => {
    for (const from of ["in_transit", "at_depot"] as const) {
      const { service, writes } = port(facts());
      await expect(service.validateLoss(ops("u-declarer"), "d1", { from })).rejects.toMatchObject({
        code: "SAME_ACTOR",
        status: 403,
      });
      expect(writes).toEqual([]);
    }
  });

  it("another person: the move carries the parcel state, and the order outcome the domain derives from the parcels once this one is lost", async () => {
    const one = port(facts());
    await one.service.validateLoss(ops("u2"), "d1", { from: "in_transit" });
    expect(one.writes).toEqual([
      {
        kind: "validate",
        expectedParcel: "in_transit",
        orderFrom: "in_transit",
        orderTo: "in_transit",
      },
    ]);
    // the other parcel was handed over: the order ends partially delivered, with the loss reported
    const done = port(
      facts({
        parcels: [
          { id: "p1", status: "in_transit" },
          { id: "p2", status: "handed_over" },
        ],
      }),
    );
    await done.service.validateLoss(ops("u2"), "d1", { from: "in_transit" });
    expect(done.writes).toEqual([
      {
        kind: "validate",
        expectedParcel: "in_transit",
        orderFrom: "in_transit",
        orderTo: "partially_delivered",
      },
    ]);
  });

  it("stale `from`: 409 staleFrom; a parcel that cannot be lost: 409 notLostable; nothing written", async () => {
    const stale = port(facts({ parcelStatus: "at_depot" }));
    expect(
      await reasonOf(stale.service.validateLoss(ops("u2"), "d1", { from: "in_transit" })),
    ).toEqual(["STATE_CONFLICT", "from", "staleFrom"]);
    const moved = port(facts({ parcelStatus: "handed_over" }));
    expect(
      await reasonOf(moved.service.validateLoss(ops("u2"), "d1", { from: "handed_over" })),
    ).toEqual(["STATE_CONFLICT", "from", "notLostable"]);
    expect(stale.writes.concat(moved.writes)).toEqual([]);
  });

  it("already validated: by the caller it is a replay (200, no write); by someone else, 409 alreadyValidated", async () => {
    const done = decl({ validated_by: "u2", validated_at: "2026-12-30T11:00:00.000Z" });
    const mine = port(facts({ parcelStatus: "lost", declaration: done }));
    expect(await mine.service.validateLoss(ops("u2"), "d1", { from: "in_transit" })).toEqual(done);
    expect(mine.writes).toEqual([]);
    const theirs = port(facts({ parcelStatus: "lost", declaration: done }));
    expect(
      await reasonOf(theirs.service.validateLoss(ops("u3"), "d1", { from: "in_transit" })),
    ).toEqual(["STATE_CONFLICT", "declaration", "alreadyValidated"]);
    expect(theirs.writes).toEqual([]);
  });
});

describe("GH-26 R2 R501 (DR10): retry and found", () => {
  const failed = (attempts: number, over: Partial<LockedParcel> = {}) =>
    locked({
      parcelStatus: "delivery_failed",
      attempts,
      parcels: [
        { id: "p1", status: "delivery_failed" },
        { id: "p2", status: "in_transit" },
      ],
      ...over,
    });

  it("R2: a retry goes to at_depot (never in_transit), carrying the state it was decided on", async () => {
    const { service, writes } = port(failed(1));
    await service.retry(ops("u1"), "p1", { from: "delivery_failed" });
    expect(writes).toEqual([
      {
        kind: "move",
        from: "delivery_failed",
        to: "at_depot",
        orderFrom: "in_transit",
        orderTo: "in_transit",
        reasonNote: null,
      },
    ]);
  });

  it("R501: at 2 failed attempts a retry is 422 RULE_REFUSED attemptsExhausted, nothing written; at 1 it passes", async () => {
    const stop = port(failed(2));
    await expect(
      stop.service.retry(ops("u1"), "p1", { from: "delivery_failed" }),
    ).rejects.toMatchObject({
      code: "RULE_REFUSED",
      status: 422,
      fields: [{ name: "attempts", reason: "attemptsExhausted" }],
    });
    expect(stop.writes).toEqual([]);
  });

  it("stale `from`: 409 staleFrom; a parcel that did not fail: 409 notRetryable; a lost one cannot be retried; nothing written", async () => {
    const stale = port(failed(1));
    expect(await reasonOf(stale.service.retry(ops("u1"), "p1", { from: "in_transit" }))).toEqual([
      "STATE_CONFLICT",
      "from",
      "staleFrom",
    ]);
    for (const status of ["in_transit", "lost", "handed_over", "returning"] as const) {
      const p = port(locked({ parcelStatus: status }));
      expect(await reasonOf(p.service.retry(ops("u1"), "p1", { from: status }))).toEqual([
        "STATE_CONFLICT",
        "from",
        "notRetryable",
      ]);
      expect(p.writes).toEqual([]);
    }
    expect(stale.writes).toEqual([]);
  });

  it("replay by state: a parcel already at the depot answers with its state and writes nothing", async () => {
    const { service, writes } = port(locked({ parcelStatus: "at_depot", attempts: 1 }));
    expect(await service.retry(ops("u1"), "p1", { from: "delivery_failed" })).toEqual({
      id: "p1",
      order_id: "o1",
      status: "at_depot",
      attempts: 1,
    });
    expect(writes).toEqual([]);
  });

  it("found: lost → at_depot; a final order stays final (the outcome is the order's own state); another state is 409 notLost", async () => {
    const done = port(
      locked({
        orderStatus: "partially_delivered",
        parcelStatus: "lost",
        parcels: [
          { id: "p1", status: "lost" },
          { id: "p2", status: "handed_over" },
        ],
      }),
    );
    await done.service.found(ops("u1"), "p1", { from: "lost" });
    expect(done.writes).toEqual([
      {
        kind: "move",
        from: "lost",
        to: "at_depot",
        orderFrom: "partially_delivered",
        orderTo: "partially_delivered",
        reasonNote: null,
      },
    ]);
    const no = port(locked({ parcelStatus: "in_transit" }));
    expect(await reasonOf(no.service.found(ops("u1"), "p1", { from: "in_transit" }))).toEqual([
      "STATE_CONFLICT",
      "from",
      "notLost",
    ]);
  });
});

describe("GH-26 R3 R501 (DR10): return, with a reason, at any attempt count", () => {
  const at = (status: "delivery_failed" | "at_depot", attempts: number) =>
    locked({
      parcelStatus: status,
      attempts,
      parcels: [
        { id: "p1", status },
        { id: "p2", status: "in_transit" },
      ],
    });

  it("a return from delivery_failed or at_depot goes to `returning` with the reason as the note, at 0, 1, 2 and 5 attempts", async () => {
    for (const status of ["delivery_failed", "at_depot"] as const)
      for (const attempts of [0, 1, 2, 5]) {
        const { service, writes } = port(at(status, attempts));
        await service.returnParcel(ops("u1"), "p1", {
          from: status,
          reason: "demande de l'expéditeur",
        });
        expect(writes).toEqual([
          {
            kind: "move",
            from: status,
            to: "returning",
            orderFrom: "in_transit",
            orderTo: "in_transit",
            reasonNote: "demande de l'expéditeur",
          },
        ]);
      }
  });

  it("another state is 409 notReturnable, a stale `from` 409 staleFrom, a parcel already returning is a replay; nothing written", async () => {
    for (const status of ["in_transit", "lost", "handed_over", "taken"] as const) {
      const p = port(locked({ parcelStatus: status }));
      expect(
        await reasonOf(p.service.returnParcel(ops("u1"), "p1", { from: status, reason: "x" })),
      ).toEqual(["STATE_CONFLICT", "from", "notReturnable"]);
      expect(p.writes).toEqual([]);
    }
    const stale = port(at("delivery_failed", 1));
    expect(
      await reasonOf(
        stale.service.returnParcel(ops("u1"), "p1", { from: "at_depot", reason: "x" }),
      ),
    ).toEqual(["STATE_CONFLICT", "from", "staleFrom"]);
    const done = port(locked({ parcelStatus: "returning", attempts: 2 }));
    expect(
      await done.service.returnParcel(ops("u1"), "p1", { from: "delivery_failed", reason: "x" }),
    ).toMatchObject({
      status: "returning",
    });
    expect(done.writes).toEqual([]);
  });
});

describe("INV4 R501 R606 DR10: the hand-back decision", () => {
  const back = (over: Partial<LockedParcel> = {}) =>
    locked({
      parcelStatus: "returning",
      parcels: [
        { id: "p1", status: "returning" },
        { id: "p2", status: "in_transit" },
      ],
      ...over,
    });

  it("R606: a returning parcel goes to returned with the fault and the note; the order stays in_transit while a sibling is open", async () => {
    const { service, writes } = port(back());
    await service.handBackParcel(ops("u1"), "p1", { from: "returning", fault: "none" });
    expect(writes).toEqual([
      {
        kind: "handBack",
        from: "returning",
        orderFrom: "in_transit",
        orderTo: "in_transit",
        fault: "none",
        reasonNote: null,
      },
    ]);
  });

  it("R501: the last open parcel ends the order: returned, or partially_delivered next to a delivered one", async () => {
    const alone = port(back({ parcels: [{ id: "p1", status: "returning" }] }));
    await alone.service.handBackParcel(ops("u1"), "p1", { from: "returning", fault: "none" });
    expect(alone.writes).toMatchObject([{ orderFrom: "in_transit", orderTo: "returned" }]);
    const mixed = port(
      back({
        parcels: [
          { id: "p1", status: "returning" },
          { id: "p2", status: "handed_over" },
        ],
      }),
    );
    await mixed.service.handBackParcel(ops("u1"), "p1", {
      from: "returning",
      fault: "gofast",
      reason: "colis abîmé",
    });
    expect(mixed.writes).toMatchObject([
      { orderTo: "partially_delivered", fault: "gofast", reasonNote: "colis abîmé" },
    ]);
  });

  it("R606: fault gofast without a reason (absent or blank) is 400 required on `reason`, before anything is read", async () => {
    for (const reason of [undefined, "", "   "]) {
      const p = port(back());
      const err = await p.service
        .handBackParcel(ops("u1"), "p1", { from: "returning", fault: "gofast", reason })
        .catch((e) => e as ApiError);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe("VALIDATION_FAILED");
      expect((err as ApiError).fields).toEqual([{ name: "reason", reason: "required" }]);
      expect(p.writes).toEqual([]);
    }
  });

  it("another state is 409 notReturning, a stale `from` 409 staleFrom, an already returned parcel is a replay; nothing written", async () => {
    for (const status of [
      "in_transit",
      "at_depot",
      "delivery_failed",
      "lost",
      "handed_over",
    ] as const) {
      const p = port(locked({ parcelStatus: status }));
      expect(
        await reasonOf(p.service.handBackParcel(ops("u1"), "p1", { from: status, fault: "none" })),
      ).toEqual(["STATE_CONFLICT", "from", "notReturning"]);
      expect(p.writes).toEqual([]);
    }
    const stale = port(back());
    expect(
      await reasonOf(
        stale.service.handBackParcel(ops("u1"), "p1", { from: "at_depot", fault: "none" }),
      ),
    ).toEqual(["STATE_CONFLICT", "from", "staleFrom"]);
    const done = port(locked({ parcelStatus: "returned" }));
    expect(
      await done.service.handBackParcel(ops("u1"), "p1", { from: "returning", fault: "none" }),
    ).toMatchObject({ status: "returned" });
    expect(done.writes).toEqual([]);
  });
});

describe("GH-26 R4 B1 DR08: assign and unassign decisions", () => {
  const lockedAssign = (over: Partial<LockedAssign> = {}): LockedAssign => ({
    orderStatus: "confirmed",
    driverEligible: true,
    parcels: [],
    attemptsMax: 2,
    driverReasons: [],
    activeMission: null,
    ...over,
  });
  const lockedMission = (
    status: LockedMission["mission"]["status"],
    orderStatus: LockedMission["orderStatus"],
    over: Partial<LockedMission["mission"]> = {},
  ): LockedMission => ({
    orderId: "o1",
    orderStatus,
    mission: { id: "m1", kind: "pickup", status, endReason: null, driverId: "d1", ...over },
  });
  function adPort(a: LockedAssign, m: LockedMission) {
    const writes: unknown[] = [];
    const p: DispatchPort = {
      async decidePickupFee() {
        throw new Error("not under test");
      },
      async rescheduleOrder() {
        throw new Error("not under test");
      },
      async declareLoss() {
        throw new Error("not under test");
      },
      async validateLoss() {
        throw new Error("not under test");
      },
      async weighParcel() {
        throw new Error("not under test");
      },
      async validateDelivery() {
        throw new Error("not under test");
      },
      async moveParcel() {
        throw new Error("not under test");
      },
      async assignMission(_actor, order, driver, decide) {
        const d = decide(a);
        writes.push(d);
        return {
          mission_id: "m1",
          order_id: order,
          driver_id: driver,
          kind: "pickup",
          status: d.via === "phone" ? "accepted" : "proposed",
          via: d.via,
          expires_at: null,
        };
      },
      async unassignMission(_actor, _id, decide) {
        const d = decide(m);
        if (d.kind === "replay") return d.result;
        writes.push(d);
        return {
          mission_id: "m1",
          order_id: "o1",
          status: "finished",
          end_reason: d.endReason,
          order_status: "confirmed",
        };
      },
    };
    return { service: new DispatchService({ port: p }), writes };
  }

  it("assign: a `confirmed` order with no active mission and an eligible driver is written; the driver and the order come from the request", async () => {
    const { service, writes } = adPort(lockedAssign(), lockedMission("proposed", "confirmed"));
    const r = await service.assign(ops("u1"), { order_id: "o1", driver_id: "d1" });
    expect(r).toMatchObject({ order_id: "o1", driver_id: "d1", status: "proposed" });
    expect(writes).toEqual([
      { kind: "assign", orderStatus: "confirmed", via: "app", reasonNote: null },
    ]);
  });

  it("assign refusals, nothing written: an active mission is 409 alreadyAssigned (first), another order state 409 notAssignable, a person who is no driver 422 notADriver", async () => {
    const run = (a: LockedAssign) => {
      const t = adPort(a, lockedMission("proposed", "confirmed"));
      return reasonOf(t.service.assign(ops("u1"), { order_id: "o1", driver_id: "d1" })).then(
        (r) => [r, t.writes],
      );
    };
    expect(await run(lockedAssign({ activeMission: { id: "m0", status: "proposed" } }))).toEqual([
      ["STATE_CONFLICT", "order", "alreadyAssigned"],
      [],
    ]);
    expect(
      await run(
        lockedAssign({ orderStatus: "assigned", activeMission: { id: "m0", status: "accepted" } }),
      ),
    ).toEqual([["STATE_CONFLICT", "order", "alreadyAssigned"], []]);
    for (const orderStatus of [
      "received",
      "assigned",
      "in_transit",
      "canceled",
      "pickup_failed",
    ] as const)
      expect(await run(lockedAssign({ orderStatus }))).toEqual([
        ["STATE_CONFLICT", "order", "notAssignable"],
        [],
      ]);
    expect(await run(lockedAssign({ driverEligible: false }))).toEqual([
      ["RULE_REFUSED", "driver_id", "notADriver"],
      [],
    ]);
  });

  it("T14 R301 R302: the first blocking reason of the driver is 422 on driver_id, after the order checks; an order that is not confirmed is 409 first; nothing written", async () => {
    const run = (a: LockedAssign) => {
      const t = adPort(a, lockedMission("proposed", "confirmed"));
      return reasonOf(t.service.assign(ops("u1"), { order_id: "o1", driver_id: "d1" })).then(
        (r) => [r, t.writes],
      );
    };
    expect(
      await run(lockedAssign({ driverReasons: ["offDuty", "zoneNotCovered", "insuranceExpired"] })),
    ).toEqual([["RULE_REFUSED", "driver_id", "offDuty"], []]);
    for (const reason of [
      "notAvailable",
      "zoneNotCovered",
      "noVehicle",
      "insuranceExpired",
      "inspectionExpired",
    ])
      expect(await run(lockedAssign({ driverReasons: [reason] }))).toEqual([
        ["RULE_REFUSED", "driver_id", reason],
        [],
      ]);
    expect(
      await run(lockedAssign({ orderStatus: "received", driverReasons: ["insuranceExpired"] })),
    ).toEqual([["STATE_CONFLICT", "order", "notAssignable"], []]);
    expect(await run(lockedAssign({ driverEligible: false, driverReasons: ["offDuty"] }))).toEqual([
      ["RULE_REFUSED", "driver_id", "notADriver"],
      [],
    ]);
  });

  it("R305 BO-07: positionLost and callOnly refuse the app only; a phone assignment goes past them but not past the other reasons", async () => {
    const run = (a: LockedAssign, via?: "app" | "phone") => {
      const t = adPort(a, lockedMission("proposed", "confirmed"));
      return reasonOf(
        t.service.assign(ops("u1"), { order_id: "o1", driver_id: "d1", ...(via ? { via } : {}) }),
      ).then((r) => [r, t.writes.length]);
    };
    for (const reason of ["positionLost", "callOnly"])
      expect(await run(lockedAssign({ driverReasons: [reason] }), "app")).toEqual([
        ["RULE_REFUSED", "driver_id", reason],
        0,
      ]);
    expect(
      await run(
        lockedAssign({ driverReasons: ["notAvailable", "positionLost", "callOnly"] }),
        "phone",
      ),
    ).toEqual([["RULE_REFUSED", "driver_id", "notAvailable"], 0]);
    const t = adPort(
      lockedAssign({ driverReasons: ["positionLost", "callOnly"] }),
      lockedMission("proposed", "confirmed"),
    );
    await t.service.assign(ops("u1"), { order_id: "o1", driver_id: "d1", via: "phone" });
    expect(t.writes.length).toBe(1);
  });

  it("T14 R304 D8: cash_approval from any role but logistics is ACCESS_DENIED before anything; reason and total go to the write; a blank or NUL reason is 400", async () => {
    const approval = { reason: "client régulier", total_millimes: 1_500_000 };
    const boss: Actor = { userId: "u2", accountId: "u2", role: "logistics" };
    const run = (actor: Actor, cash_approval: typeof approval) => {
      const t = adPort(lockedAssign(), lockedMission("proposed", "confirmed"));
      const work = t.service.assign(actor, { order_id: "o1", driver_id: "d1", cash_approval });
      return { t, work };
    };
    for (const role of ["operations", "admin", "agent"] as const) {
      const { t, work } = run({ ...boss, role }, approval);
      await expect(work).rejects.toMatchObject({ code: "ACCESS_DENIED" });
      expect(t.writes).toEqual([]);
    }
    const ok = run(boss, approval);
    await ok.work;
    expect(ok.t.writes).toEqual([
      {
        kind: "assign",
        orderStatus: "confirmed",
        via: "app",
        reasonNote: null,
        cashApproval: { reason: "client régulier", totalMillimes: 1_500_000 },
      },
    ]);
    for (const reason of ["   ", "a\u0000b"]) {
      const bad = run(boss, { ...approval, reason });
      expect(await reasonOf(bad.work)).toEqual([
        "VALIDATION_FAILED",
        "cash_approval.reason",
        "invalid",
      ]);
      expect(bad.t.writes).toEqual([]);
    }
  });

  it("T14 BO-07: `via` defaults to app; `phone` and the reason go to the write; a NUL in the reason is 400 before the lock", async () => {
    const t = adPort(lockedAssign(), lockedMission("proposed", "confirmed"));
    const r = await t.service.assign(ops("u1"), {
      order_id: "o1",
      driver_id: "d1",
      via: "phone",
      reason: "appel du 16 déc.",
    });
    expect(r).toMatchObject({ status: "accepted", via: "phone", expires_at: null });
    expect(t.writes).toEqual([
      { kind: "assign", orderStatus: "confirmed", via: "phone", reasonNote: "appel du 16 déc." },
    ]);
    const bad = adPort(lockedAssign(), lockedMission("proposed", "confirmed"));
    expect(
      await reasonOf(
        bad.service.assign(ops("u1"), { order_id: "o1", driver_id: "d1", reason: "\u0000" }),
      ),
    ).toEqual(["VALIDATION_FAILED", "reason", "invalid"]);
    expect(bad.writes).toEqual([]);
  });

  it("T14 R302 R304: the checks of the database under the lock (DR302 and DR304 with the reason as the hint) are 422 RULE_REFUSED on driver_id", () => {
    for (const [code, hint] of [
      ["DR302", "insuranceExpired"],
      ["DR304", "cashCeiling"],
      ["DR304", "cashNotRemitted"],
    ] as const) {
      const e = dispatchErrorOf({ cause: { code, hint } }) as ApiError;
      expect([e.code, e.fields]).toEqual(["RULE_REFUSED", [{ name: "driver_id", reason: hint }]]);
    }
  });

  it("unassign: a `proposed` mission is withdrawn (the order stays `confirmed`); an `accepted` or `arrived` one is driverRemoved (`assigned` to `confirmed`)", async () => {
    const a = adPort(lockedAssign(), lockedMission("proposed", "confirmed"));
    await a.service.unassign(ops("u1"), { mission_id: "m1", from: "proposed" });
    expect(a.writes).toEqual([
      {
        kind: "unassign",
        from: "proposed",
        endReason: "withdrawn",
        orderFrom: "confirmed",
        orderTo: "confirmed",
        reasonNote: null,
      },
    ]);
    for (const status of ["accepted", "arrived"] as const) {
      const t = adPort(lockedAssign(), lockedMission(status, "assigned"));
      await t.service.unassign(ops("u1"), { mission_id: "m1", from: status });
      expect(t.writes).toEqual([
        {
          kind: "unassign",
          from: status,
          endReason: "driverRemoved",
          orderFrom: "assigned",
          orderTo: "confirmed",
          reasonNote: null,
        },
      ]);
    }
  });

  it("B2 R3: unassign passes the staff reason as the note of the events; a NUL is 400 before the lock", async () => {
    const t = adPort(lockedAssign(), lockedMission("proposed", "confirmed"));
    await t.service.unassign(ops("u1"), { mission_id: "m1", from: "proposed", reason: "erreur" });
    expect(t.writes).toMatchObject([{ kind: "unassign", reasonNote: "erreur" }]);
    const n = adPort(lockedAssign(), lockedMission("proposed", "confirmed"));
    const err = await n.service
      .unassign(ops("u1"), { mission_id: "m1", from: "proposed", reason: "\u0000" })
      .catch((e: ApiError) => e);
    expect([(err as ApiError).code, (err as ApiError).fields]).toEqual([
      "VALIDATION_FAILED",
      [{ name: "reason", reason: "invalid" }],
    ]);
    expect(n.writes).toEqual([]);
  });

  it("unassign refusals, nothing written: a stale `from` is 409 staleFrom; a mission that is not a pickup in a live state, or an order out of step, 409 notUnassignable", async () => {
    const run = (m: LockedMission, from: "proposed" | "accepted" | "arrived") => {
      const t = adPort(lockedAssign(), m);
      return reasonOf(t.service.unassign(ops("u1"), { mission_id: "m1", from })).then((r) => [
        r,
        t.writes,
      ]);
    };
    expect(await run(lockedMission("accepted", "assigned"), "proposed")).toEqual([
      ["STATE_CONFLICT", "from", "staleFrom"],
      [],
    ]);
    expect(await run(lockedMission("refused", "confirmed"), "proposed")).toEqual([
      ["STATE_CONFLICT", "from", "staleFrom"],
      [],
    ]);
    expect(await run(lockedMission("proposed", "assigned"), "proposed")).toEqual([
      ["STATE_CONFLICT", "mission", "notUnassignable"],
      [],
    ]);
    expect(await run(lockedMission("accepted", "confirmed"), "accepted")).toEqual([
      ["STATE_CONFLICT", "mission", "notUnassignable"],
      [],
    ]);
    expect(
      await run(lockedMission("proposed", "confirmed", { kind: "delivery" }), "proposed"),
    ).toEqual([["STATE_CONFLICT", "mission", "notUnassignable"], []]);
  });

  it("unassign replay by state: a mission already ended `withdrawn` or `driverRemoved` answers the result again, nothing written", async () => {
    for (const [endReason, from] of [
      ["withdrawn", "proposed"],
      ["driverRemoved", "accepted"],
    ] as const) {
      const t = adPort(lockedAssign(), lockedMission("finished", "confirmed", { endReason }));
      expect(await t.service.unassign(ops("u1"), { mission_id: "m1", from })).toEqual({
        mission_id: "m1",
        order_id: "o1",
        status: "finished",
        end_reason: endReason,
        order_status: "confirmed",
      });
      expect(t.writes).toEqual([]);
    }
  });
});

describe("GH-26 B2 R7 DR10: reschedule decisions", () => {
  const NOW = new Date("2026-12-30T10:00:00.000Z");
  const hours = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();
  const win = (a: number, b: number) => ({ start_at: hours(a), end_at: hours(b) });
  const lockedOrder = (over: Partial<LockedReschedule> = {}): LockedReschedule => ({
    orderStatus: "pickup_failed",
    service: "standard",
    pickupSlot: win(-5, -3),
    deliverySlot: null,
    ...over,
  });
  function rPort(f: LockedReschedule) {
    const writes: unknown[] = [];
    const p: DispatchPort = {
      async decidePickupFee() {
        throw new Error("not under test");
      },
      async declareLoss() {
        throw new Error("not under test");
      },
      async validateLoss() {
        throw new Error("not under test");
      },
      async weighParcel() {
        throw new Error("not under test");
      },
      async validateDelivery() {
        throw new Error("not under test");
      },
      async moveParcel() {
        throw new Error("not under test");
      },
      async assignMission() {
        throw new Error("not under test");
      },
      async unassignMission() {
        throw new Error("not under test");
      },
      async rescheduleOrder(_actor, id, decide) {
        const d = decide(f);
        if (d.kind === "replay") return d.result;
        writes.push(d);
        return { id, status: "confirmed", pickup_slot: { start_at: d.start, end_at: d.end } };
      },
    };
    return { service: new DispatchService({ port: p, now: () => NOW }), writes };
  }
  const run = (f: LockedReschedule, slot: { start_at: string; end_at: string }) => {
    const t = rPort(f);
    return reasonOf(t.service.reschedule(ops("u1"), "o1", { from: "pickup_failed", slot })).then(
      (r) => [r, t.writes],
    );
  };

  it("a future window on a pickup_failed order is written with the state it was decided on", async () => {
    const t = rPort(lockedOrder());
    const r = await t.service.reschedule(ops("u1"), "o1", {
      from: "pickup_failed",
      slot: win(24, 26),
    });
    expect(r).toEqual({ id: "o1", status: "confirmed", pickup_slot: win(24, 26) });
    expect(t.writes).toEqual([
      {
        kind: "reschedule",
        from: "pickup_failed",
        start: hours(24),
        end: hours(26),
        reasonNote: null,
      },
    ]);
  });

  it("B2 R3: the staff reason goes to the write as the note of the event", async () => {
    const t = rPort(lockedOrder());
    await t.service.reschedule(ops("u1"), "o1", {
      from: "pickup_failed",
      slot: win(24, 26),
      reason: "client absent, rappelé",
    });
    expect(t.writes).toMatchObject([{ kind: "reschedule", reasonNote: "client absent, rappelé" }]);
  });

  it("RV-22: a reason with a NUL character is 400 VALIDATION_FAILED on `reason`, before the lock; nothing written", async () => {
    const t = rPort(lockedOrder());
    const err = await t.service
      .reschedule(ops("u1"), "o1", { from: "pickup_failed", slot: win(24, 26), reason: "a\u0000b" })
      .catch((e: ApiError) => e);
    expect([(err as ApiError).code, (err as ApiError).fields]).toEqual([
      "VALIDATION_FAILED",
      [{ name: "reason", reason: "invalid" }],
    ]);
    expect(t.writes).toEqual([]);
  });

  it("supervisor ruling: a scheduled order whose stored delivery slot is over is 422 slotInvalid on `service.slot`, even with a future pickup window; nothing written", async () => {
    for (const end of [0, -1]) {
      const t = rPort(lockedOrder({ service: "scheduled", deliverySlot: win(end - 2, end) }));
      const err = await t.service
        .reschedule(ops("u1"), "o1", { from: "pickup_failed", slot: win(1, 2) })
        .catch((e: ApiError) => e);
      expect([(err as ApiError).code, (err as ApiError).fields]).toEqual([
        "RULE_REFUSED",
        [{ name: "service.slot", reason: "slotInvalid" }],
      ]);
      expect(t.writes).toEqual([]);
    }
    // one minute before the end it is still allowed (the pickup starts before the slot ends)
    const ok = rPort(lockedOrder({ service: "scheduled", deliverySlot: win(-1, 1 / 60) }));
    await ok.service.reschedule(ops("u1"), "o1", { from: "pickup_failed", slot: win(0, 1) });
    expect(ok.writes).toHaveLength(1);
  });

  it("R7, with the stored delivery slot and the API clock: a window already over is 422 slotPast, empty or reversed slotEndBeforeStart, a pickup that starts where a scheduled delivery slot ends slotAfterDelivery; one minute before is written; nothing written for the refused", async () => {
    const scheduled = lockedOrder({ service: "scheduled", deliverySlot: win(48, 50) });
    const refused = [
      [lockedOrder(), win(-2, -1), "slotPast"],
      [lockedOrder(), win(-1, 0), "slotPast"], // ends at the clock
      [lockedOrder(), win(26, 26), "slotEndBeforeStart"],
      [lockedOrder(), win(26, 24), "slotEndBeforeStart"],
      [scheduled, win(50, 52), "slotAfterDelivery"],
      [scheduled, win(51, 52), "slotAfterDelivery"],
    ] as const;
    for (const [f, slot, reason] of refused)
      expect(await run(f, slot)).toEqual([["RULE_REFUSED", "slot", reason], []]);
    const edge = {
      start_at: new Date(NOW.getTime() + 50 * 3_600_000 - 60_000).toISOString(),
      end_at: hours(52),
    };
    const ok = rPort(scheduled);
    await ok.service.reschedule(ops("u1"), "o1", { from: "pickup_failed", slot: edge });
    expect(ok.writes).toHaveLength(1);
  });

  it("an order that is not pickup_failed is 409 staleFrom, nothing written; an order already `confirmed` with this window is a replay: 200, nothing written", async () => {
    for (const orderStatus of [
      "received",
      "confirmed",
      "assigned",
      "in_transit",
      "canceled",
    ] as const)
      expect(await run(lockedOrder({ orderStatus }), win(24, 26))).toEqual([
        ["STATE_CONFLICT", "from", "staleFrom"],
        [],
      ]);
    const done = rPort(lockedOrder({ orderStatus: "confirmed", pickupSlot: win(24, 26) }));
    expect(
      await done.service.reschedule(ops("u1"), "o1", { from: "pickup_failed", slot: win(24, 26) }),
    ).toEqual({ id: "o1", status: "confirmed", pickup_slot: win(24, 26) });
    expect(done.writes).toEqual([]);
  });
});

describe("GH-26 S2: dispatchErrorOf maps the races the locks cannot see to the API's answers", () => {
  it("23505 on missions_one_active_pickup (as drizzle wraps it, and bare) is 409 alreadyAssigned, never a 500", () => {
    for (const raw of [
      { cause: { code: "23505", constraint: "missions_one_active_pickup" } },
      { code: "23505", constraint: "missions_one_active_pickup" },
    ]) {
      const e = dispatchErrorOf(raw);
      expect([e?.code, e?.fields]).toEqual([
        "STATE_CONFLICT",
        [{ name: "order", reason: "alreadyAssigned" }],
      ]);
    }
  });

  it("T14 R304 D8: the hint cashApprovalOutdated is RULE_REFUSED on cash_approval, another DR304 on driver_id", () => {
    const of = (hint: string) => {
      const e = dispatchErrorOf({ cause: { code: "DR304", hint } });
      return [e?.code, e?.fields];
    };
    expect(of("cashApprovalOutdated")).toEqual([
      "RULE_REFUSED",
      [{ name: "cash_approval", reason: "cashApprovalOutdated" }],
    ]);
    expect(of("cashCeiling")).toEqual([
      "RULE_REFUSED",
      [{ name: "driver_id", reason: "cashCeiling" }],
    ]);
  });

  it("a 23505 on another constraint is not taken for this one", () => {
    const e = dispatchErrorOf({ cause: { code: "23505", constraint: "something_else" } });
    expect(e?.fields).not.toEqual([{ name: "order", reason: "alreadyAssigned" }]);
  });
});

describe("BOR6 BO-08 DR10: the depot and the scale", () => {
  const actor = { userId: "u1", role: "logistics" } as Actor;
  const run = async (
    facts: LockedParcel,
    call: (s: DispatchService) => Promise<unknown>,
  ): Promise<[unknown, unknown[]]> => {
    const { service, writes } = port(facts);
    const got = await call(service).catch((e: ApiError) => [
      e.code,
      e.fields?.[0]?.name,
      e.fields?.[0]?.reason,
    ]);
    return [got, writes];
  };
  const taken = (over: Partial<LockedParcel> = {}) =>
    locked({
      parcelStatus: "taken",
      orderStatus: "picked_up",
      parcels: [
        { id: "p1", status: "taken" },
        { id: "p2", status: "taken" },
      ],
      ...over,
    });

  it("receive: taken goes to at_depot and the order in_transit; an open pickup and another state are refused", async () => {
    const [, writes] = await run(taken(), (s) => s.receive(actor, "p1", { from: "taken" }));
    expect(writes).toEqual([
      {
        kind: "move",
        from: "taken",
        to: "at_depot",
        orderFrom: "picked_up",
        orderTo: "in_transit",
        reasonNote: null,
      },
    ]);
    expect(
      await run(taken({ pickupOpen: true }), (s) => s.receive(actor, "p1", { from: "taken" })),
    ).toEqual([["STATE_CONFLICT", "from", "pickupOpen"], []]);
    expect(await run(locked(), (s) => s.receive(actor, "p1", { from: "in_transit" }))).toEqual([
      ["STATE_CONFLICT", "from", "notReceivable"],
      [],
    ]);
  });

  it("weigh: the stored weight replays whatever `from`; else a stale from, then a state or a final order that cannot be weighed", async () => {
    const weigh = (from: "taken" | "in_transit", weight_g: number) => (s: DispatchService) =>
      s.weigh(actor, "p1", { from, weight_g });
    expect((await run(taken({ weightMeasuredG: 900 }), weigh("in_transit", 900)))[1]).toEqual([]);
    expect(await run(taken(), weigh("in_transit", 900))).toEqual([
      ["STATE_CONFLICT", "from", "staleFrom"],
      [],
    ]);
    expect(await run(locked(), weigh("in_transit", 900))).toEqual([
      ["STATE_CONFLICT", "from", "notWeighable"],
      [],
    ]);
    expect(await run(taken({ orderStatus: "lost" }), weigh("taken", 900))).toEqual([
      ["STATE_CONFLICT", "from", "notWeighable"],
      [],
    ]);
    expect((await run(taken(), weigh("taken", 1301)))[1]).toEqual([
      { kind: "weigh", from: "taken", weightG: 1301, over: true },
    ]);
  });
});

describe("WA5 (DR10): a parcel a driver who disappeared still has", () => {
  const lost = (parcelStatus: LockedParcel["parcelStatus"]) =>
    port(locked({ toRecover: true, parcelStatus, attempts: 2 }));

  it("WA5: retry and return are refused toRecover, also on a parcel already returning; nothing written", async () => {
    for (const [status, move] of [
      ["delivery_failed", "retry"],
      ["delivery_failed", "return"],
      ["returning", "return"],
    ] as const) {
      const p = lost(status);
      const work =
        move === "retry"
          ? p.service.retry(ops("u1"), "p1", { from: status })
          : p.service.returnParcel(ops("u1"), "p1", { from: status, reason: "x" });
      expect(await reasonOf(work)).toEqual(["STATE_CONFLICT", "from", "toRecover"]);
      expect(p.writes).toEqual([]);
    }
  });

  it("WA5: receive takes it to the depot whatever its tries; one that is returning is only recovered", async () => {
    const failed = lost("delivery_failed");
    await failed.service.receive(ops("u1"), "p1", { from: "delivery_failed" });
    expect(failed.writes).toMatchObject([{ kind: "move", to: "at_depot" }]);
    const back = lost("returning");
    expect(await back.service.receive(ops("u1"), "p1", { from: "returning" })).toMatchObject({
      status: "returning",
    });
    expect(back.writes).toEqual([{ kind: "recover" }]);
  });
});
