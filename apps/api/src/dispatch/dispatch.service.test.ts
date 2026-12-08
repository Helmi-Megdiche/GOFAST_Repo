import { describe, expect, it } from "vitest";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import {
  DispatchService,
  type DispatchPort,
  type LockedLoss,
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
  parcels: [
    { id: "p1", status: "in_transit" },
    { id: "p2", status: "in_transit" },
  ],
  openDeclaration: null,
  ...over,
});

/** A port that hands `facts` to the decision and records what the repo would then write. */
function port(facts: LockedParcel | LockedLoss) {
  const writes: unknown[] = [];
  const p: DispatchPort = {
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
    async moveParcel(_actor, id, decide) {
      const d = decide(facts);
      if (d.kind === "replay") return d.parcel;
      writes.push(d);
      return { id, order_id: "o1", status: d.to, attempts: 1 };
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
