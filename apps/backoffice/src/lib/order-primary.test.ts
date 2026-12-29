import { BACKOFFICE_ROLES, type BackofficeRole, type ParcelStatus } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import { ORDER_STATUSES, type OrderStatus } from "./order-filters";
import { primaryAction } from "./order-primary";
import type { OrderDetail } from "./orders";

const MISSION = { id: "m", kind: "delivery", status: "accepted" };
const order = (
  status: OrderStatus,
  parcels: ParcelStatus[] = [],
  over: Record<string, unknown> = {},
) =>
  ({
    status,
    parcels: parcels.map((s, i) => ({ id: `p${i}`, status: s })),
    staff: { active_mission: null },
    weight_price: null,
    ...over,
  }) as unknown as OrderDetail;

const who = (o: OrderDetail) =>
  Object.fromEntries(
    BACKOFFICE_ROLES.flatMap((role) => {
      const action = primaryAction(o, role);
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

  it("assigns a delivery to make again only from the depot, with no price waiting", () => {
    for (const status of ["picked_up", "in_transit"] as const) {
      expect(who(order(status, ["at_depot"]))).toEqual(each("assign", DR08));
      expect(who(order(status, ["taken"]))).toEqual({});
      expect(who(order(status, ["at_depot"], { weight_price: { status: "pending" } }))).toEqual({});
      expect(who(order(status, ["at_depot"], { weight_price: { status: "refused" } }))).toEqual({});
      expect(who(order(status, ["at_depot"], { staff: { active_mission: MISSION } }))).toEqual({});
    }
  });
});
