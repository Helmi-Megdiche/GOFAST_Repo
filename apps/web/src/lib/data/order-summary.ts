import type { ParcelView } from "./account-orders";

/**
 * What the C03 subtitle says about an order's parcels (N1, S5).
 * - `count` is the number of parcels still in the order (a canceled parcel is not counted). When
 *   none is left, as on a canceled order, it is every parcel, so the number always matches the
 *   "Colis n" cards under it: never "0 colis" above a card.
 * - `fragile` is true when any parcel is fragile (the mockup: "Standard, 1 petit colis, fragile").
 */
export function parcelSummary(parcels: Pick<ParcelView, "status" | "fragile">[]): {
  count: number;
  fragile: boolean;
} {
  const active = parcels.filter((parcel) => parcel.status !== "canceled").length;
  return {
    count: active > 0 ? active : parcels.length,
    fragile: parcels.some((parcel) => parcel.fragile),
  };
}
