import { describe, expect, it } from "vitest";
import { missionEndOf, parcelStateOf } from "./parcel-state";
import type { ParcelState } from "./delivery-sender";

const item = (outcome: "delivered" | "failed" | null) => ({ parcelId: "p1", outcome });
const phone = (state: ParcelState) => ({ parcelState: () => state });

describe("LIV-06 #480 the server's outcome fills in what the phone does not know", () => {
  it("LIV-06 a phone that lost its memory reads delivered and failed from the server", () => {
    expect(parcelStateOf(phone("inTransit"), "m1", item("delivered"))).toBe("handedOver");
    expect(parcelStateOf(phone("inTransit"), "m1", item("failed"))).toBe("failed");
    expect(parcelStateOf(phone("inTransit"), "m1", item(null))).toBe("inTransit");
  });

  it("LIV-06 what the phone knows comes first", () => {
    for (const known of ["handedOver", "pendingCheck", "pendingFailure", "failed"] as const)
      expect(parcelStateOf(phone(known), "m1", item("delivered"))).toBe(known);
  });

  it("LIV-08 a parcel the server already settled is not still to do at the mission end", () => {
    const mission = {
      items: [item(null), { parcelId: "p2", outcome: "delivered" as const }],
      cashMillimes: 48_500,
    };
    expect(missionEndOf(mission)).toEqual({
      parcelIds: ["p1"],
      cashMillimes: 48_500,
      someFailed: false,
    });
    const failed = { ...mission, items: [...mission.items, item("failed")] };
    expect(missionEndOf(failed)).toMatchObject({ someFailed: true });
  });
});
