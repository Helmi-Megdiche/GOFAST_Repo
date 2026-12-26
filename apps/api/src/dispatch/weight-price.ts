import { sql } from "drizzle-orm";
import {
  MAX_PARCEL_WEIGHT_G,
  effectiveWeightG,
  type WeightToleranceRule,
  weightToleranceG,
} from "@fastgo/domain";
import type { Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { EditPricing, PriceSpec, Priced } from "../pricing/pricing.service.ts";

/** R208 (RA9): the delivery is under way: the parcel is with the driver, not on a scale, and the cash of the round follows the total. */
export async function deliveryRunning(tx: Tx, orderId: string): Promise<boolean> {
  return (
    (
      await tx.execute(
        sql`select 1 from core.missions m join core.orders o on o.id = m.order_id
             where m.order_id = ${orderId}::uuid and o.owner_company_id is not null and m.kind = 'delivery'
               and m.status in ('accepted', 'arrived') and m.end_reason is null`,
      )
    ).rows.length > 0
  );
}

/** R208: the rule an order keeps, from its three columns of `core.orders`. */
export const toleranceRuleOf = (order: Record<string, unknown>): WeightToleranceRule => ({
  flatG: Number(order.weight_tolerance_flat_g),
  flatUpToG: Number(order.weight_tolerance_flat_up_to_g),
  percent: Number(order.weight_tolerance_percent),
});

/**
 * R208 (RA9): what the measured weight of a merchant's parcel adds to its price, in the transaction of `core.weigh_parcel` (the order is
 * locked). Priced on the order's own grid (R206) as the difference between the measured and the declared weight, so nothing else of the price
 * moves. `core.price_parcel_weight` keeps it and asks the merchant, or lowers the order. A private customer, an order with no stored price
 * and a weight line with no amount change nothing.
 */
export async function repriceForWeight(
  tx: Tx,
  pricing: EditPricing,
  parcelId: string,
  at: Date,
): Promise<void> {
  const p = (
    await tx.execute(
      sql`select o.owner_company_id, o.lines, o.service, p.size, p.weight_declared_g, p.weight_measured_g,
                 o.weight_tolerance_flat_g, o.weight_tolerance_flat_up_to_g, o.weight_tolerance_percent,
                 coalesce(o.departure_zone_id, pa.zone_id) as departure_zone_id, coalesce(o.arrival_zone_id, ra.zone_id) as arrival_zone_id
            from core.parcels p
            join core.orders o on o.id = p.order_id
            left join core.addresses pa on pa.id = o.pickup_address_id
            left join core.recipients r on r.id = o.recipient_id
            left join core.addresses ra on ra.id = r.address_id
           where p.id = ${parcelId}::uuid`,
    )
  ).rows[0] as {
    owner_company_id: string | null;
    lines: Priced["lines"] | null;
    service: PriceSpec["service"];
    size: PriceSpec["parcelType"];
    weight_declared_g: number | null;
    weight_measured_g: number | null;
    weight_tolerance_flat_g: number;
    weight_tolerance_flat_up_to_g: number;
    weight_tolerance_percent: number;
    departure_zone_id: string | null;
    arrival_zone_id: string | null;
  };
  if (!p.owner_company_id || p.weight_declared_g == null || !p.arrival_zone_id) return;
  if (p.lines?.find((l) => l.kind === "weight")?.millimes == null) return;
  const { arrival_zone_id: arrivalZoneId, weight_declared_g: declared } = p;
  const effective = effectiveWeightG(
    declared,
    p.weight_measured_g,
    weightToleranceG(declared, toleranceRuleOf(p)),
  );
  let extra = 0;
  if (effective > declared) {
    // The weight line depends on the weight alone: the options and the surcharge are not read here.
    const lineAt = async (weight: number) =>
      (
        await pricing.priceAt({
          service: p.service,
          parcelType: p.size,
          parcels: [{ weight_g: Math.min(weight, MAX_PARCEL_WEIGHT_G) }],
          fragile: false,
          packaging: false,
          departureZoneId: p.departure_zone_id ?? arrivalZoneId,
          arrivalZoneId,
          heldSurchargeMillimes: 0,
        })
      ).lines.find((l) => l.kind === "weight")?.millimes;
    try {
      const heavy = await lineAt(effective);
      const light = await lineAt(declared);
      if (heavy == null || light == null) return;
      extra = heavy - light;
    } catch (error) {
      // the grid no longer prices this service: there is no price, the weight is stored all the same
      if (error instanceof ApiError && error.code === "RULE_REFUSED") return;
      throw error;
    }
  }
  await tx.execute(
    sql`select core.price_parcel_weight(${parcelId}::uuid, ${extra}::bigint, ${at.toISOString()}::timestamptz)`,
  );
}
