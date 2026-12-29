import { BACKOFFICE_ROLES, type BackofficeRole, type ParcelStatus } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import { ORDER_STATUSES, type OrderStatus } from "./order-filters";
import { dispatchHref, parcelsToCheck, primaryAction } from "./order-primary";
import type { OrderDetail } from "./orders";
import type { ParcelDetail } from "./parcels";

const MISSION = { id: "m", kind: "delivery", status: "accepted" };
const order = (
  status: OrderStatus,
  parcels: ParcelStatus[] = [],
  over: Record<string, unknown> = {},
) =>
  ({
    status,
    parcels: parcels.map((s, i) => ({ id: `p${i}`, status: s, attempts: 0 })),
    staff: { active_mission: null },
    weight_price: null,
    ...over,
  }) as unknown as OrderDetail;

/** What the parcel reads say, which the order read does not: the tries allowed and a parcel to recover from a driver. */
const read = (status: ParcelStatus, attempts = 0, recover_from: unknown = null) =>
  ({ status, attempts, attempts_max: 2, recover_from }) as unknown as ParcelDetail;

const who = (o: OrderDetail, reads: ParcelDetail[] | null = null) =>
  Object.fromEntries(
    BACKOFFICE_ROLES.flatMap((role) => {
      const action = primaryAction(o, role, reads);
      return action ? [[role, action.kind]] : [];
    }),
  );
const each = (kind: string, roles: BackofficeRole[]) =>
  Object.fromEntries(roles.map((role) => [role, kind]));

const DR05: BackofficeRole[] = ["operations", "agent", "admin"];
const DR10: BackofficeRole[] = ["operations", "agent", "logistics", "admin"];
const DR08: BackofficeRole[] = ["operations", "logistics", "admin"];

/** With no mission and no parcel to speak of, what each state asks of whom. */
const BY_STATE: Record<OrderStatus, Record<string, string>> = {
  received: each("confirm", DR05),
  confirmed: each("assign", DR08),
  assigned: {},
  pickup_failed: each("reschedule", DR10),
  picked_up: {},
  in_transit: {},
  delivered: {},
  partially_delivered: {},
  returned: {},
  lost: {},
  canceled: {},
};

describe("BO10 the one orange button of the order page", () => {
  it.each(ORDER_STATUSES)("%s, over every role", (status) => {
    expect(who(order(status))).toEqual(BY_STATE[status]);
  });

  it("offers nothing to assign while a mission is active, or without the staff part", () => {
    expect(who(order("confirmed", [], { staff: { active_mission: MISSION } }))).toEqual({});
    expect(who(order("confirmed", [], { staff: null }))).toEqual({});
    expect(who(order("confirmed", [], { staff: undefined }))).toEqual({});
  });

  it("sends a failed delivery to its parcel, before anything else to assign", () => {
    const failed = order("in_transit", ["at_depot", "delivery_failed"]);
    expect(who(failed)).toEqual(each("decide", DR10));
    expect(primaryAction(failed, "agent")).toEqual({ kind: "decide", parcelId: "p1" });
  });

  describe("a delivery, as core.delivery_ready_parcels and assignableLeg read it", () => {
    for (const status of ["picked_up", "in_transit"] as const) {
      it(`${status}: a depot parcel with a try left, and none with no try left`, () => {
        const o = order(status, ["at_depot"]);
        expect(who(o, [read("at_depot", 1)])).toEqual(each("assign", DR08));
        expect(who(o, [read("at_depot", 2)])).toEqual({});
      });

      it(`${status}: a parcel taken whose delivery offer was refused or ran out, not one to recover`, () => {
        const o = order(status, ["taken"]);
        expect(who(o, [read("taken")])).toEqual(each("assign", DR08));
        expect(who(o, [read("taken", 0, { driver_id: "d" })])).toEqual({});
      });
    }

    it("offers nothing before the parcels are read", () => {
      expect(who(order("in_transit", ["taken"]))).toEqual({});
    });

    it("reads the parcels only when the answer matters", () => {
      const o = order("in_transit", ["taken", "handed_over", "at_depot"]);
      expect(parcelsToCheck(o, "logistics")).toEqual(["p0", "p2"]);
      expect(parcelsToCheck(o, "agent")).toEqual([]);
      expect(parcelsToCheck(o, "customer_service")).toEqual([]);
      for (const other of [
        order("confirmed", ["to_collect"]),
        order("delivered", ["handed_over"]),
        order("in_transit", ["delivery_failed", "taken"]),
        order("in_transit", ["handed_over"]),
        order("in_transit", ["taken"], { staff: { active_mission: MISSION } }),
        order("in_transit", ["taken"], { weight_price: { status: "pending" } }),
        order("in_transit", ["taken"], { weight_price: { status: "refused" } }),
      ])
        expect(parcelsToCheck(other, "logistics")).toEqual([]);
    });
  });

  it("opens the dispatch with the order, its zone and its offer: the queue's own filters", () => {
    const o = order("confirmed", [], {
      id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a02",
      service: "express",
      departure: { zone_id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a11" },
      arrival: { zone_id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a12" },
    });
    expect(dispatchHref(o, "pickup")).toBe(
      "/dispatch?zone=6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a11&service=express&order=6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a02",
    );
    expect(dispatchHref(o, "delivery")).toContain("zone=6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a12&");
  });
});
