import { describe, expect, it } from "vitest";
import {
  cascadesOf,
  checkLossValidation,
  checkUnassign,
  parcelNextStep,
  checkWithdrawProposal,
  checkStaffParcelMove,
  STAFF_PARCEL_MOVES,
  checkMissionMove,
  checkOrderMove,
  checkParcelMove,
  checkPublicEndReason,
  DERIVED_ORDER_STATES,
  deriveOrderOutcome,
  FINAL_ORDER_STATES,
  FINAL_PARCEL_STATES,
  MISSION_ACTIVE,
  MISSION_NEXT,
  nextOrderOutcome,
  ORDER_NEXT,
  LABEL_PRINTABLE,
  PARCEL_NEXT,
  SCAN_ALLOWED,
  type EndReason,
  type MissionStatus,
  type OrderStatus,
  type ParcelStatus,
  assignableLeg,
} from "./states";

// The expected values are literals copied from regles.md "États" and NOT read from the tables under
// test: a test that builds its expectation from ORDER_NEXT, PARCEL_NEXT... passes whatever they say (RV-12).
const ORDERS: OrderStatus[] = [
  "received",
  "confirmed",
  "assigned",
  "pickup_failed",
  "picked_up",
  "in_transit",
  "delivered",
  "partially_delivered",
  "returned",
  "lost",
  "canceled",
];
const PARCELS: ParcelStatus[] = [
  "to_collect",
  "taken",
  "at_depot",
  "in_transit",
  "delivery_failed",
  "returning",
  "handed_over",
  "returned",
  "lost",
  "canceled",
];
const MISSIONS: MissionStatus[] = [
  "proposed",
  "accepted",
  "refused",
  "expired",
  "arrived",
  "finished",
];
const OK = { ok: true };

/** Every legal move as "from>to", written by hand from regles.md. */
const ORDER_LEGAL = new Set([
  "received>confirmed",
  "received>canceled",
  "confirmed>assigned",
  "confirmed>canceled",
  "assigned>picked_up",
  "assigned>pickup_failed",
  "assigned>canceled",
  "assigned>confirmed",
  "pickup_failed>confirmed",
  "pickup_failed>canceled",
  "picked_up>in_transit",
  "picked_up>lost",
  "in_transit>delivered",
  "in_transit>partially_delivered",
  "in_transit>returned",
  "in_transit>lost",
]);
const PARCEL_LEGAL = new Set([
  "to_collect>taken",
  "to_collect>canceled",
  "taken>at_depot",
  "taken>in_transit",
  "taken>lost",
  "at_depot>in_transit",
  "at_depot>returning",
  "at_depot>lost",
  "in_transit>handed_over",
  "in_transit>delivery_failed",
  "in_transit>lost",
  "delivery_failed>at_depot",
  "delivery_failed>in_transit",
  "delivery_failed>returning",
  "delivery_failed>lost",
  "returning>returned",
  "returning>lost",
  "lost>at_depot",
]);
const MISSION_LEGAL = new Set([
  "proposed>accepted",
  "proposed>refused",
  "proposed>expired",
  "proposed>finished",
  "accepted>arrived",
  "accepted>finished",
  "arrived>finished",
]);
const DERIVED_LITERAL = [
  "picked_up",
  "in_transit",
  "delivered",
  "partially_delivered",
  "returned",
  "lost",
];
const FINAL_ORDER_LITERAL = ["delivered", "partially_delivered", "returned", "lost", "canceled"];
const SCAN_LITERAL = [
  "assigned",
  "picked_up",
  "in_transit",
  "delivered",
  "partially_delivered",
  "returned",
  "lost",
];
const MISSION_ACTIVE_LITERAL = ["proposed", "accepted", "arrived"];
const legal = (set: Set<string>, from: string, to: string) => set.has(`${from}>${to}`);

describe("the shared tables are the regles.md ones (RV-12: literals, not the tables themselves)", () => {
  const pairs = <S extends string>(table: Readonly<Record<S, readonly S[]>>) =>
    new Set(
      (Object.keys(table) as S[]).flatMap((from) => table[from].map((to) => `${from}>${to}`)),
    );
  it("ORDER_NEXT, PARCEL_NEXT and MISSION_NEXT list exactly the legal pairs", () => {
    expect(pairs(ORDER_NEXT)).toEqual(ORDER_LEGAL);
    expect(pairs(PARCEL_NEXT)).toEqual(PARCEL_LEGAL);
    expect(pairs(MISSION_NEXT)).toEqual(MISSION_LEGAL);
    expect(Object.keys(ORDER_NEXT).sort()).toEqual([...ORDERS].sort());
    expect(Object.keys(PARCEL_NEXT).sort()).toEqual([...PARCELS].sort());
    expect(Object.keys(MISSION_NEXT).sort()).toEqual([...MISSIONS].sort());
  });
  it("the state sets are exactly the literals (derived, final, scan, active)", () => {
    expect([...DERIVED_ORDER_STATES].sort()).toEqual([...DERIVED_LITERAL].sort());
    expect([...FINAL_ORDER_STATES].sort()).toEqual([...FINAL_ORDER_LITERAL].sort());
    expect([...SCAN_ALLOWED].sort()).toEqual([...SCAN_LITERAL].sort());
    expect([...MISSION_ACTIVE].sort()).toEqual([...MISSION_ACTIVE_LITERAL].sort());
  });
  it("the tables cannot be changed at run time", () => {
    expect(() => (ORDER_NEXT.received as OrderStatus[]).push("lost")).toThrow();
    expect(
      () => ((MISSION_NEXT as unknown as Record<string, string[]>).refused = ["accepted"]),
    ).toThrow();
    expect(() => (SCAN_ALLOWED as OrderStatus[]).push("confirmed")).toThrow();
    expect(() => (FINAL_PARCEL_STATES as ParcelStatus[]).push("taken")).toThrow();
  });
});

describe("checkOrderMove (ADR-1, regles.md: États d'une commande)", () => {
  for (const from of ORDERS) {
    for (const to of ORDERS) {
      const expected = DERIVED_LITERAL.includes(to)
        ? { refused: "derivedState", from, to }
        : legal(ORDER_LEGAL, from, to)
          ? OK
          : { refused: "illegalTransition", from, to };
      it(`${from} → ${to}`, () => {
        expect(checkOrderMove(from, to)).toEqual(expected);
      });
    }
  }

  it("the legal direct moves are exactly the table minus the derived states", () => {
    const legal = ORDERS.flatMap((from) =>
      ORDERS.filter((to) => "ok" in checkOrderMove(from, to)).map((to) => `${from}>${to}`),
    );
    expect(legal.sort()).toEqual(
      [
        "received>confirmed",
        "received>canceled",
        "confirmed>assigned",
        "confirmed>canceled",
        "assigned>pickup_failed",
        "assigned>canceled",
        "assigned>confirmed",
        "pickup_failed>confirmed",
        "pickup_failed>canceled",
      ].sort(),
    );
  });
});

describe("checkParcelMove (ADR-1, regles.md: États d'un colis)", () => {
  for (const from of PARCELS) {
    for (const to of PARCELS) {
      // A scan is checked against an order that accepts it, so only the parcel table is tested here.
      const expected = legal(PARCEL_LEGAL, from, to)
        ? OK
        : { refused: "illegalTransition", from, to };
      it(`${from} → ${to}`, () => {
        expect(checkParcelMove(from, to, "assigned")).toEqual(expected);
      });
    }
  }

  it("a scan reads the order first: orderNotAssigned, never illegalTransition", () => {
    for (const order of ORDERS) {
      const expected = SCAN_LITERAL.includes(order) ? OK : { refused: "orderNotAssigned" };
      expect(checkParcelMove("to_collect", "taken", order)).toEqual(expected);
      // Even from a state that cannot be scanned, the order is looked at first.
      if (!SCAN_LITERAL.includes(order))
        expect(checkParcelMove("canceled", "taken", order)).toEqual({
          refused: "orderNotAssigned",
        });
    }
    expect(checkParcelMove("to_collect", "taken", null)).toEqual({ refused: "orderNotAssigned" });
    expect(checkParcelMove("canceled", "taken", "assigned")).toEqual({
      refused: "illegalTransition",
      from: "canceled",
      to: "taken",
    });
  });

  it("only a scan depends on the order: other moves ignore it", () => {
    expect(checkParcelMove("taken", "at_depot", "canceled")).toEqual(OK);
    expect(checkParcelMove("lost", "at_depot", null)).toEqual(OK);
  });
});

describe("checkMissionMove (H1, endReasonInternal)", () => {
  const mission = (status: MissionStatus, kind: "pickup" | "delivery" = "pickup") => ({
    kind,
    status,
  });
  const SCANNED: ParcelStatus[] = ["taken", "to_collect"];

  for (const from of MISSIONS) {
    for (const to of MISSIONS) {
      // A normal finish (no endReason) needs `arrived`, so it is OK only from arrived; every other
      // cell of the finished column is illegalTransition, whatever the table says.
      const expected = legal(MISSION_LEGAL, from, to)
        ? to === "finished" && from !== "arrived"
          ? { refused: "illegalTransition", from, to }
          : OK
        : { refused: "illegalTransition", from, to };
      it(`${from} → ${to} (public, no endReason)`, () => {
        expect(checkMissionMove(mission(from), to, null, SCANNED, "public")).toEqual(expected);
      });
    }
  }

  it("a public call that sets an endReason is refused first, before any other check", () => {
    for (const reason of ["driverRemoved", "pickupFailed", "orderCanceled"] as const) {
      for (const from of MISSIONS) {
        expect(checkMissionMove(mission(from), "finished", reason, SCANNED, "public")).toEqual({
          refused: "endReasonInternal",
        });
      }
      // Even a move that would be illegal anyway.
      expect(checkMissionMove(mission("refused"), "accepted", reason, [], "public")).toEqual({
        refused: "endReasonInternal",
      });
    }
  });

  it("a public normal finish (endReason null) stays allowed", () => {
    expect(checkMissionMove(mission("arrived"), "finished", null, SCANNED, "public")).toEqual(OK);
  });

  it("H1: only a cascade ends a mission early, from proposed, accepted or arrived", () => {
    for (const from of ["proposed", "accepted", "arrived"] as const) {
      for (const reason of ["driverRemoved", "pickupFailed", "orderCanceled"] as const) {
        expect(checkMissionMove(mission(from), "finished", reason, [], "cascade")).toEqual(OK);
      }
    }
    expect(
      checkMissionMove(mission("finished"), "finished", "orderCanceled", [], "cascade"),
    ).toEqual({
      refused: "illegalTransition",
      from: "finished",
      to: "finished",
    });
    expect(
      checkMissionMove(mission("refused"), "finished", "orderCanceled", [], "cascade"),
    ).toEqual({
      refused: "illegalTransition",
      from: "refused",
      to: "finished",
    });
  });

  it("a cascade endReason on a move that is not a finish is illegalTransition", () => {
    for (const to of ["accepted", "refused", "expired", "arrived"] as const) {
      expect(checkMissionMove(mission("proposed"), to, "orderCanceled", [], "cascade")).toEqual({
        refused: "illegalTransition",
        from: "proposed",
        to,
      });
    }
    expect(
      checkMissionMove(mission("accepted"), "arrived", "driverRemoved", [], "cascade"),
    ).toEqual({ refused: "illegalTransition", from: "accepted", to: "arrived" });
  });

  it("a normal finish is only allowed from arrived", () => {
    for (const from of ["proposed", "accepted"] as const) {
      expect(checkMissionMove(mission(from), "finished", null, SCANNED, "public")).toEqual({
        refused: "illegalTransition",
        from,
        to: "finished",
      });
    }
  });

  it("R502 pickup finish: needs a parcel that left to_collect and was not canceled (noParcelTaken)", () => {
    const finish = (parcels: ParcelStatus[], kind: "pickup" | "delivery" = "pickup") =>
      checkMissionMove(mission("arrived", kind), "finished", null, parcels, "public");
    const refused = { refused: "noParcelTaken", from: "arrived", to: "finished" };
    expect(finish(["to_collect", "to_collect"])).toEqual(refused);
    expect(finish(["canceled", "to_collect"])).toEqual(refused);
    expect(finish([])).toEqual(refused);
    // Any other state counts as scanned, even once the parcel has moved on.
    for (const s of PARCELS.filter((p) => p !== "to_collect" && p !== "canceled")) {
      expect(finish(["to_collect", s]), s).toEqual(OK);
    }
    // A delivery mission has no scan rule.
    expect(finish(["to_collect"], "delivery")).toEqual(OK);
  });
});

describe("checkPublicEndReason (endReasonInternal, for every subject)", () => {
  it("refuses any end reason, accepts none or undefined", () => {
    for (const reason of ["driverRemoved", "pickupFailed", "orderCanceled"] as const) {
      expect(checkPublicEndReason(reason)).toEqual({ refused: "endReasonInternal" });
    }
    expect(checkPublicEndReason(null)).toEqual(OK);
    expect(checkPublicEndReason(undefined)).toEqual(OK);
  });
});

describe("deriveOrderOutcome", () => {
  it("picked_up while every counted parcel is taken", () => {
    expect(deriveOrderOutcome(["taken", "taken"])).toBe("picked_up");
  });

  for (const s of [
    "in_transit",
    "at_depot",
    "delivery_failed",
    "returning",
    "handed_over",
  ] as const) {
    it(`in_transit with ${s} and the other taken`, () => {
      expect(deriveOrderOutcome([s, "taken"])).toBe("in_transit");
    });
  }

  it("the four outcomes (T19: partially_delivered when one parcel came back)", () => {
    expect(deriveOrderOutcome(["handed_over", "handed_over", "handed_over"])).toBe("delivered");
    expect(deriveOrderOutcome(["handed_over", "handed_over", "returned"])).toBe(
      "partially_delivered",
    ); // T19
    expect(deriveOrderOutcome(["handed_over", "lost"])).toBe("partially_delivered");
    expect(deriveOrderOutcome(["returned", "lost"])).toBe("returned");
    expect(deriveOrderOutcome(["lost", "lost"])).toBe("lost");
  });

  it("H3: ignores canceled parcels, and throws when none counts", () => {
    expect(deriveOrderOutcome(["handed_over", "canceled"])).toBe("delivered");
    expect(() => deriveOrderOutcome(["canceled"])).toThrow();
    expect(() => deriveOrderOutcome([])).toThrow();
  });

  it("H4 never moves backward: an in_transit order stays in_transit while a parcel is not final", () => {
    expect(deriveOrderOutcome(["taken", "lost"], "in_transit")).toBe("in_transit");
    expect(deriveOrderOutcome(["taken", "lost"], "picked_up")).toBe("picked_up");
  });

  it("final parcel states are handed_over returned lost canceled", () => {
    expect([...FINAL_PARCEL_STATES].sort()).toEqual(
      ["canceled", "handed_over", "lost", "returned"].sort(),
    );
  });
});

describe("nextOrderOutcome (ADR-1, H4, lossReported)", () => {
  it("before pickup the order keeps its own state, whatever the parcels", () => {
    for (const status of ["received", "confirmed", "pickup_failed"] as const) {
      expect(nextOrderOutcome(status, ["to_collect", "to_collect"])).toEqual({
        status,
        lossReported: false,
      });
    }
    expect(nextOrderOutcome("assigned", ["to_collect", "canceled"]).status).toBe("assigned");
  });

  it("the first scan on an assigned order gives picked_up", () => {
    expect(nextOrderOutcome("assigned", ["taken", "to_collect"])).toEqual({
      status: "picked_up",
      lossReported: false,
    });
  });

  it("a change that keeps the outcome keeps the state", () => {
    expect(nextOrderOutcome("picked_up", ["taken", "taken"]).status).toBe("picked_up");
    expect(nextOrderOutcome("in_transit", ["in_transit", "taken"]).status).toBe("in_transit");
  });

  it("an only counted parcel lost right after the scan gives picked_up → lost (ruling of 5 Nov)", () => {
    expect(nextOrderOutcome("picked_up", ["lost", "canceled"])).toEqual({
      status: "lost",
      lossReported: true,
    });
  });

  it("the outcomes, and lossReported is true while any counted parcel is lost", () => {
    expect(nextOrderOutcome("in_transit", ["handed_over", "handed_over"])).toEqual({
      status: "delivered",
      lossReported: false,
    });
    expect(nextOrderOutcome("in_transit", ["returned", "lost"])).toEqual({
      status: "returned",
      lossReported: true,
    });
    expect(nextOrderOutcome("in_transit", ["handed_over", "lost"])).toEqual({
      status: "partially_delivered",
      lossReported: true,
    });
  });

  it("H4: a final order stays final when a lost parcel turns up", () => {
    for (const status of FINAL_ORDER_STATES) {
      expect(nextOrderOutcome(status, ["at_depot", "handed_over"]).status).toBe(status);
    }
    expect(nextOrderOutcome("lost", ["at_depot"])).toEqual({ status: "lost", lossReported: false });
  });

  it("throws on a derived move the order table does not list, instead of returning it", () => {
    // assigned → in_transit is not in ORDER_NEXT (a bad fixture or a bug in the derivation).
    expect(() => nextOrderOutcome("assigned", ["at_depot", "to_collect"])).toThrow(
      /not in ORDER_NEXT/,
    );
  });
});

describe("cascadesOf (ADR-1, H1)", () => {
  const order = (from: OrderStatus, to: OrderStatus) => cascadesOf({ type: "order", from, to });
  const none = {
    endPickupMission: null,
    cancelToCollectParcels: false,
    expireRecipientLink: false,
  };

  it("assigned → confirmed ends the pickup mission: driverRemoved", () => {
    expect(order("assigned", "confirmed")).toEqual({ ...none, endPickupMission: "driverRemoved" });
  });

  it("assigned → pickup_failed ends the pickup mission: pickupFailed", () => {
    expect(order("assigned", "pickup_failed")).toEqual({
      ...none,
      endPickupMission: "pickupFailed",
    });
  });

  it("every cancel ends the mission, cancels the to_collect parcels and expires the link", () => {
    for (const from of ["received", "confirmed", "assigned", "pickup_failed"] as const) {
      expect(order(from, "canceled")).toEqual({
        endPickupMission: "orderCanceled",
        cancelToCollectParcels: true,
        expireRecipientLink: true,
      });
    }
  });

  it("the link expires on every final order state, derived ones included", () => {
    for (const to of FINAL_ORDER_STATES) {
      expect(order("in_transit", to).expireRecipientLink, to).toBe(true);
    }
    expect(order("in_transit", "delivered")).toEqual({ ...none, expireRecipientLink: true });
    expect(order("picked_up", "lost")).toEqual({ ...none, expireRecipientLink: true });
  });

  it("a move to a state that is not final expires nothing and ends nothing", () => {
    expect(order("received", "confirmed")).toEqual(none);
    expect(order("confirmed", "assigned")).toEqual(none);
    expect(order("assigned", "picked_up")).toEqual(none);
    expect(order("picked_up", "in_transit")).toEqual(none);
    expect(order("pickup_failed", "confirmed")).toEqual(none);
  });

  it("a normal pickup finish cancels the parcels never handed to the driver", () => {
    const mission = (kind: "pickup" | "delivery", to: MissionStatus, endReason: EndReason) =>
      cascadesOf({ type: "mission", kind, to, endReason });
    expect(mission("pickup", "finished", null)).toEqual({ ...none, cancelToCollectParcels: true });
    // Not an early end, not a delivery, not another state.
    expect(mission("pickup", "finished", "orderCanceled")).toEqual(none);
    expect(mission("delivery", "finished", null)).toEqual(none);
    expect(mission("pickup", "arrived", null)).toEqual(none);
  });
});

describe("walk: random legal parcel moves keep every order event in ORDER_NEXT", () => {
  // A small deterministic generator: the domain has no random source.
  function rng(seed: number) {
    let state = seed;
    return () => {
      state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
      return state / 4_294_967_296;
    };
  }

  it("from an assigned order of three parcels, 300 walks of legal moves never throw", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const next = rng(seed);
      let order: OrderStatus = "assigned";
      const parcels: ParcelStatus[] = ["to_collect", "to_collect", "to_collect"];
      for (let step = 0; step < 40; step++) {
        const i = Math.floor(next() * parcels.length);
        const from = parcels[i]!;
        const options = PARCEL_NEXT[from].filter((to) => "ok" in checkParcelMove(from, to, order));
        if (options.length === 0) continue;
        const to = options[Math.floor(next() * options.length)]!;
        parcels[i] = to;
        const outcome = nextOrderOutcome(order, parcels);
        if (outcome.status !== order) {
          expect(ORDER_NEXT[order]).toContain(outcome.status);
          order = outcome.status;
        }
      }
    }
  });
});

describe("checkLossValidation (R1, technique-api.md:65: nobody validates their own work)", () => {
  it("refuses the person who declared the loss, whatever the role; accepts another person", () => {
    expect(checkLossValidation("u1", "u1")).toEqual({ refused: "sameActor" });
    expect(checkLossValidation("u1", "u2")).toEqual({ ok: true });
  });
  it("compares ids exactly: no trimming, no case folding, an empty id is never a validator", () => {
    expect(checkLossValidation("U1", "u1")).toEqual({ ok: true });
    expect(checkLossValidation("u1", " u1")).toEqual({ ok: true });
    expect(checkLossValidation("u1", "")).toEqual({ refused: "noActor" });
    expect(checkLossValidation("", "")).toEqual({ refused: "noActor" });
  });
});

describe("checkStaffParcelMove (R2, R501, DR10): what staff may do with a parcel, and where it goes", () => {
  const STATUSES: ParcelStatus[] = [
    "to_collect",
    "taken",
    "at_depot",
    "in_transit",
    "delivery_failed",
    "returning",
    "handed_over",
    "returned",
    "lost",
    "canceled",
  ];

  it("R2: a retry always goes to at_depot, never to in_transit (no delivery mission in 26: a parcel on the road has nobody)", () => {
    expect(STAFF_PARCEL_MOVES.retry.to).toBe("at_depot");
    expect(STAFF_PARCEL_MOVES.found.to).toBe("at_depot");
    expect(STAFF_PARCEL_MOVES.return.to).toBe("returning");
    for (const kind of ["retry", "found", "return"] as const)
      expect(STAFF_PARCEL_MOVES[kind].to).not.toBe("in_transit");
  });

  it("retry only from delivery_failed, found only from lost, return from at_depot or delivery_failed: every other state is refused (literals, RV-12)", () => {
    const ok = {
      retry: ["delivery_failed"],
      found: ["lost"],
      return: ["at_depot", "delivery_failed"],
    } as const;
    for (const kind of ["retry", "found", "return"] as const)
      for (const status of STATUSES) {
        const got = checkStaffParcelMove(kind, { status, attempts: 0 }, 2);
        const allowed = (ok[kind] as readonly string[]).includes(status);
        expect([kind, status, "ok" in got]).toEqual([kind, status, allowed]);
        if (!allowed) expect(got).toMatchObject({ refused: "illegalTransition", from: status });
      }
  });

  it("every move it allows is in the PARCEL_NEXT table (the table stays the one rule source)", () => {
    for (const kind of ["retry", "found", "return"] as const)
      for (const from of STAFF_PARCEL_MOVES[kind].from)
        expect(PARCEL_NEXT[from]).toContain(STAFF_PARCEL_MOVES[kind].to);
  });

  it.each([1, 2, 3])(
    "R501: a retry is refused once the parcel failed the order's %i times; a return is never refused for the count",
    (max) => {
      const retry = (attempts: number) =>
        checkStaffParcelMove("retry", { status: "delivery_failed", attempts }, max);
      expect(retry(max - 1)).toEqual({ ok: true });
      expect(retry(max)).toEqual({ refused: "attemptsExhausted" });
      expect(retry(max + 1)).toEqual({ refused: "attemptsExhausted" });
      for (const attempts of [0, 1, 2, 5])
        expect(
          checkStaffParcelMove("return", { status: "delivery_failed", attempts }, max),
        ).toEqual({ ok: true });
    },
  );
});

describe("INV4 R501 R606 DR10: handBack, the sender gets a returning parcel back", () => {
  const STATUSES: ParcelStatus[] = [
    "to_collect",
    "taken",
    "at_depot",
    "in_transit",
    "delivery_failed",
    "returning",
    "handed_over",
    "returned",
    "lost",
    "canceled",
  ];

  it("handBack goes from returning to returned only; every other state is refused with notReturning (literals, RV-12)", () => {
    expect(STAFF_PARCEL_MOVES.handBack.to).toBe("returned");
    expect([...STAFF_PARCEL_MOVES.handBack.from]).toEqual(["returning"]);
    for (const status of STATUSES) {
      const got = checkStaffParcelMove("handBack", { status, attempts: 0 }, 2);
      if (status === "returning") expect(got).toEqual({ ok: true });
      else expect([status, got]).toEqual([status, { refused: "notReturning" }]);
    }
  });

  it("the order outcome after the last parcel is handed back: returned, or partially_delivered with a delivered sibling; not final while another is open", () => {
    expect(nextOrderOutcome("in_transit", ["returned"]).status).toBe("returned");
    expect(nextOrderOutcome("in_transit", ["returned", "handed_over"]).status).toBe(
      "partially_delivered",
    );
    expect(nextOrderOutcome("in_transit", ["returned", "in_transit"]).status).toBe("in_transit");
  });
});

describe("R4 B1 DR08: staff unassign a pickup mission (RV-04)", () => {
  const STATES: MissionStatus[] = [
    "proposed",
    "accepted",
    "refused",
    "expired",
    "arrived",
    "finished",
  ];
  const KINDS = ["pickup", "delivery"] as const;

  it("checkWithdrawProposal: only a `proposed` pickup mission that has not ended; every other state and kind is refused", () => {
    for (const kind of KINDS)
      for (const status of STATES)
        for (const endReason of [null, "driverRemoved"] as EndReason[]) {
          const got = checkWithdrawProposal({ kind, status, endReason });
          const allowed = kind === "pickup" && status === "proposed" && endReason === null;
          expect([kind, status, endReason, "ok" in got]).toEqual([
            kind,
            status,
            endReason,
            allowed,
          ]);
        }
  });

  it("`withdrawn` is an internal end reason: a public move cannot set it (checkMissionMove refuses it first); a cascade finishes a `proposed` mission with it", () => {
    for (const status of STATES)
      expect(
        checkMissionMove({ kind: "pickup", status }, "finished", "withdrawn", [], "public"),
      ).toEqual({ refused: "endReasonInternal" });
    expect(checkPublicEndReason("withdrawn")).toEqual({ refused: "endReasonInternal" });
    expect(
      checkMissionMove(
        { kind: "pickup", status: "proposed" },
        "finished",
        "withdrawn",
        [],
        "cascade",
      ),
    ).toEqual({ ok: true });
  });

  it("checkUnassign: a `proposed` mission is withdrawn and the order stays `confirmed`; an `accepted` or `arrived` one is `driverRemoved` and the order goes `assigned` to `confirmed`", () => {
    expect(
      checkUnassign({ kind: "pickup", status: "proposed", endReason: null }, "confirmed"),
    ).toEqual({
      ok: true,
      endReason: "withdrawn",
      orderFrom: "confirmed",
      orderTo: "confirmed",
    });
    for (const status of ["accepted", "arrived"] as const)
      expect(checkUnassign({ kind: "pickup", status, endReason: null }, "assigned")).toEqual({
        ok: true,
        endReason: "driverRemoved",
        orderFrom: "assigned",
        orderTo: "confirmed",
      });
    // the order move is the one the table and the cascade give
    expect(checkOrderMove("assigned", "confirmed")).toEqual({ ok: true });
    expect(cascadesOf({ type: "order", from: "assigned", to: "confirmed" }).endPickupMission).toBe(
      "driverRemoved",
    );
  });

  it("checkUnassign refuses every other mission state, kind and order state", () => {
    for (const kind of KINDS)
      for (const status of STATES)
        for (const order of ORDERS) {
          const got = checkUnassign({ kind, status, endReason: null }, order);
          // #443: a delivery offer nobody accepted can be taken back too.
          const ok =
            kind === "pickup"
              ? (status === "proposed" && order === "confirmed") ||
                ((status === "accepted" || status === "arrived") && order === "assigned")
              : status === "proposed" && (order === "picked_up" || order === "in_transit");
          expect([kind, status, order, "ok" in got]).toEqual([kind, status, order, ok]);
          if (!ok) expect(got).toMatchObject({ refused: "illegalTransition" });
        }
    expect(
      checkUnassign({ kind: "pickup", status: "accepted", endReason: "driverRemoved" }, "assigned"),
    ).toMatchObject({
      refused: "illegalTransition",
    });
  });
});

describe("WA5 DR10: a parcel to recover from a driver who disappeared", () => {
  const move = (kind: "receive" | "retry" | "return", status: ParcelStatus) =>
    checkStaffParcelMove(kind, { status, attempts: 2, toRecover: true }, 2);

  it("retry and return are refused toRecover", () => {
    expect(move("retry", "delivery_failed")).toEqual({ refused: "toRecover" });
    expect(move("return", "delivery_failed")).toEqual({ refused: "toRecover" });
  });

  it("receive takes a taken or failed parcel to the depot whatever its tries; returning has no move", () => {
    expect(move("receive", "taken")).toEqual({ ok: true });
    expect(move("receive", "delivery_failed")).toEqual({ ok: true });
    expect(move("receive", "returning")).toMatchObject({ refused: "illegalTransition" });
  });

  it("it gives no delivery leg to anyone", () => {
    const taken = { status: "taken" as const, attempts: 0, toRecover: true };
    expect(assignableLeg("in_transit", [taken], 2)).toBeNull();
    expect(assignableLeg("in_transit", [taken, { status: "at_depot", attempts: 0 }], 2)).toBe(
      "delivery",
    );
  });
});

describe("R301 R501 R503 assignableLeg: what staff can give a driver now", () => {
  const p = (status: ParcelStatus, attempts = 0) => ({ status, attempts });

  it("R301 a confirmed order: its pickup", () => {
    expect(assignableLeg("confirmed", [p("to_collect")], 2)).toBe("pickup");
  });

  it("R501 R503 a picked up or in transit order with a ready parcel: its delivery", () => {
    expect(assignableLeg("picked_up", [p("taken")], 2)).toBe("delivery");
    expect(assignableLeg("in_transit", [p("handed_over"), p("at_depot", 1)], 2)).toBe("delivery");
  });

  it("R501 a parcel at the depot with no attempt left, or in another state, is not ready", () => {
    expect(assignableLeg("in_transit", [p("at_depot", 2)], 2)).toBeNull();
    for (const status of ["in_transit", "delivery_failed", "returning", "lost"] as const)
      expect(assignableLeg("in_transit", [p(status)], 2)).toBeNull();
  });

  it.each([1, 3])("R501 the order's maximum %i bounds the delivery leg", (max) => {
    expect(assignableLeg("in_transit", [p("at_depot", max - 1)], max)).toBe("delivery");
    expect(assignableLeg("in_transit", [p("at_depot", max)], max)).toBeNull();
  });

  it("H4 a final order stays final, even with a parcel found again; other states have no leg", () => {
    for (const status of [
      "received",
      "assigned",
      "pickup_failed",
      "delivered",
      "partially_delivered",
      "returned",
      "lost",
      "canceled",
    ] as const)
      expect(assignableLeg(status, [p("at_depot")], 2)).toBeNull();
  });
});

describe("BO-08 (BOR6): receive at the depot", () => {
  it("DR10: receive starts from taken only and ends at at_depot", () => {
    expect(STAFF_PARCEL_MOVES.receive).toEqual({ from: ["taken"], to: "at_depot" });
    expect(checkStaffParcelMove("receive", { status: "taken", attempts: 0 }, 2)).toEqual(OK);
    for (const status of [
      "to_collect",
      "at_depot",
      "in_transit",
      "delivery_failed",
      "lost",
    ] as const)
      expect(checkStaffParcelMove("receive", { status, attempts: 0 }, 2)).toMatchObject({
        refused: "illegalTransition",
      });
  });
});

describe("parcelNextStep (BO-08, R501, R503, T18)", () => {
  const S = { answerHours: 24, keepHours: 48, attemptsMax: 2 };
  const failedAt = "2027-03-10T09:00:00.000Z";
  const slotStart = "2027-03-11T07:00:00.000Z";
  const base = {
    status: "delivery_failed" as ParcelStatus,
    attempts: 1,
    lossOpen: false,
    failedAt: failedAt as string | null,
    slotStart: null as string | null,
    orderStatus: "in_transit" as OrderStatus,
    price: null as "pending" | "refused" | null,
    toRecover: false,
  };
  const step = (over: Partial<typeof base>) => parcelNextStep({ ...base, ...over }, S);
  const day1 = "2027-03-11T09:00:00.000Z";
  const day2 = "2027-03-12T09:00:00.000Z";

  it("R208 RA9: an open price holds a new attempt and a picked up parcel, due at failure + 48 h", () => {
    for (const over of [
      { slotStart },
      { status: "at_depot" as const },
      { status: "taken" as const },
    ]) {
      expect(step({ ...over, price: "pending" })).toEqual({
        action: "awaitMerchant",
        deadlineAt: day2,
      });
      expect(step({ ...over, price: "refused" })).toEqual({
        action: "decideReturn",
        deadlineAt: day2,
      });
    }
    expect(step({ status: "taken", failedAt: null, price: "pending" })).toEqual({
      action: "awaitMerchant",
      deadlineAt: null,
    });
  });
  it("R208 RA9: every other step keeps its precedence over an open price", () => {
    expect(step({ price: "pending" })).toEqual({ action: "awaitRecipient", deadlineAt: day1 });
    expect(step({ status: "returning", price: "refused" }).action).toBe("handBack");
    expect(step({ lossOpen: true, price: "pending" }).action).toBe("validateLoss");
    expect(step({ attempts: 2, price: "pending" }).action).toBe("decideReturn");
    expect(step({ status: "in_transit", price: "pending" }).action).toBeNull();
  });
  it("an open loss declaration comes first, with no deadline", () => {
    for (const status of ["delivery_failed", "returning", "at_depot", "taken"] as const)
      expect(step({ status, lossOpen: true })).toEqual({
        action: "validateLoss",
        deadlineAt: null,
      });
  });
  it("WA5: a parcel to recover is to recover, with no deadline, whatever its state; only an open loss comes first", () => {
    for (const status of ["taken", "delivery_failed", "returning"] as const) {
      expect(step({ status, toRecover: true, price: "pending" })).toEqual({
        action: "recover",
        deadlineAt: null,
      });
      expect(step({ status, toRecover: true, lossOpen: true }).action).toBe("validateLoss");
    }
  });
  it("a failure with a try left and no answer waits for the recipient: failure + 24 h", () => {
    expect(step({})).toEqual({ action: "awaitRecipient", deadlineAt: day1 });
    expect(step({ failedAt: null })).toEqual({ action: "awaitRecipient", deadlineAt: null });
  });
  it("a chosen window is a new attempt, due at its start", () => {
    expect(step({ slotStart })).toEqual({ action: "newAttempt", deadlineAt: slotStart });
    expect(step({ slotStart, status: "at_depot" })).toEqual({
      action: "newAttempt",
      deadlineAt: slotStart,
    });
  });
  it("at the depot with a try left: failure + 48 h, none when it never failed", () => {
    expect(step({ status: "at_depot" })).toEqual({ action: "newAttempt", deadlineAt: day2 });
    expect(step({ status: "at_depot", failedAt: null, attempts: 0 })).toEqual({
      action: "newAttempt",
      deadlineAt: null,
    });
  });
  it("R501: no try left proposes the return, failure + 48 h, whatever window was picked", () => {
    for (const status of ["delivery_failed", "at_depot"] as const)
      expect(step({ status, attempts: 2, slotStart })).toEqual({
        action: "decideReturn",
        deadlineAt: day2,
      });
  });
  it.each([1, 3])(
    "R501: the order's maximum %i decides when the return is proposed",
    (attemptsMax) => {
      const next = (attempts: number) =>
        parcelNextStep({ ...base, attempts }, { ...S, attemptsMax }).action;
      expect(next(attemptsMax - 1)).toBe("awaitRecipient");
      expect(next(attemptsMax)).toBe("decideReturn");
    },
  );
  it("H4: a parcel at the depot of a final order has no new attempt", () => {
    for (const orderStatus of FINAL_ORDER_STATES)
      expect(step({ status: "at_depot", attempts: 0, slotStart, orderStatus })).toEqual({
        action: "decideReturn",
        deadlineAt: day2,
      });
  });
  it("returning is handed back; nothing to do for the other states", () => {
    expect(step({ status: "returning" })).toEqual({ action: "handBack", deadlineAt: null });
    for (const status of [
      "to_collect",
      "taken",
      "in_transit",
      "handed_over",
      "returned",
      "lost",
      "canceled",
    ] as const)
      expect(step({ status })).toEqual({ action: null, deadlineAt: null });
  });
});

describe("checkUnassign of a delivery offer (#443)", () => {
  const delivery = (status: MissionStatus, endReason: EndReason = null) => ({
    kind: "delivery" as const,
    status,
    endReason,
  });
  it("a proposed delivery is withdrawn and the order keeps its state", () => {
    for (const s of ["picked_up", "in_transit"] as const)
      expect(checkUnassign(delivery("proposed"), s)).toEqual({
        ok: true,
        endReason: "withdrawn",
        orderFrom: s,
        orderTo: s,
      });
  });
  it("an accepted or arrived delivery, an ended one and another order state are refused", () => {
    for (const status of ["accepted", "arrived", "finished", "refused", "expired"] as const)
      expect(checkUnassign(delivery(status), "in_transit")).toMatchObject({
        refused: "illegalTransition",
      });
    expect(checkUnassign(delivery("proposed", "withdrawn"), "in_transit")).toMatchObject({
      refused: "illegalTransition",
    });
    for (const s of ["confirmed", "assigned", "delivered", "lost", "canceled"] as const)
      expect(checkUnassign(delivery("proposed"), s)).toMatchObject({
        refused: "illegalTransition",
      });
  });
});

describe("PRO-06 BO-08: which parcel states may still get a label", () => {
  it("PRO-06: every parcel state is decided on purpose: still on its way to the recipient means printable", () => {
    expect(Object.keys(LABEL_PRINTABLE).sort()).toEqual(Object.keys(PARCEL_NEXT).sort());
    expect(
      Object.entries(LABEL_PRINTABLE)
        .filter(([, printable]) => printable)
        .map(([status]) => status)
        .sort(),
    ).toEqual(["at_depot", "delivery_failed", "in_transit", "taken", "to_collect"]);
  });
});
