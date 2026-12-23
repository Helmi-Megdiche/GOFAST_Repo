import { sql } from "drizzle-orm";
import {
  MAX_PARCEL_WEIGHT_G,
  priceWithWeightLine,
  weightsToPrice,
} from "@fastgo/domain";
import type { ParcelStatus } from "@fastgo/domain";
import type { Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { EditPricing, Priced } from "../pricing/pricing.service.ts";

/**
 * R208 (RA9): prices a merchant's order again after a weighing, in the transaction of `core.weigh_parcel` (the order is locked).
 * `core.apply_weight_price` stores what it means: a higher total waits for the merchant, a lower one applies. Only the weight line moves,
 * priced on the order's own grid (R206). A private customer, an order with no stored price and a weight line with no amount change nothing.
 */
export async function repriceForWeight(
  tx: Tx,
  pricing: EditPricing,
  orderId: string,
  at: Date,
): Promise<void> {
  const o = (
    await tx.execute(
      sql`select o.owner_company_id, o.total_millimes, o.lines, o.service,
                 coalesce(o.departure_zone_id, pa.zone_id) as departure_zone_id, coalesce(o.arrival_zone_id, ra.zone_id) as arrival_zone_id,
                 w.base_total_millimes, w.base_lines, c.weights as covered
            from core.orders o
            left join core.addresses pa on pa.id = o.pickup_address_id
            left join core.recipients r on r.id = o.recipient_id
            left join core.addresses ra on ra.id = r.address_id
            left join lateral (select x.base_total_millimes, x.base_lines from core.order_weight_prices x
                                where x.order_id = o.id order by x.seq desc limit 1) w on true
            left join lateral (select x.weights from core.order_weight_prices x
                                where x.order_id = o.id and x.status in ('accepted', 'lowered') order by x.seq desc limit 1) c on true
           where o.id = ${orderId}::uuid`,
    )
  ).rows[0] as {
    owner_company_id: string | null;
    total_millimes: string;
    lines: Priced["lines"] | null;
    service: Parameters<EditPricing["priceAt"]>[0]["service"];
    departure_zone_id: string | null;
    arrival_zone_id: string | null;
    base_total_millimes: string | null;
    base_lines: Priced["lines"] | null;
    covered: Record<string, number> | null;
  };
  if (!o.owner_company_id || !o.lines || !o.arrival_zone_id) return;
  const parcels = (
    await tx.execute(
      sql`select id, status, size, weight_declared_g, weight_measured_g from core.parcels where order_id = ${orderId}::uuid
           order by position nulls last, id`,
    )
  ).rows as {
    id: string;
    status: ParcelStatus;
    size: Parameters<EditPricing["priceAt"]>[0]["parcelType"];
    weight_declared_g: number | null;
    weight_measured_g: number | null;
  }[];
  if (parcels.some((p) => p.weight_declared_g == null)) return;
  const { weightsG, askedIds } = weightsToPrice(
    parcels.map((p) => ({
      id: p.id,
      status: p.status,
      declaredG: p.weight_declared_g!,
      measuredG: p.weight_measured_g,
      coveredG: o.covered?.[p.id] ?? null,
    })),
  );
  const heavy = parcels.flatMap((p, i) =>
    weightsG[i]! > p.weight_declared_g! ? [[p.id, weightsG[i]!] as const] : [],
  );
  // never reweighed above the tolerance: the order has the price it was made with
  if (!o.base_lines && heavy.length === 0) return;
  const base = o.base_lines
    ? { totalMillimes: Number(o.base_total_millimes), lines: o.base_lines }
    : { totalMillimes: Number(o.total_millimes), lines: o.lines };
  let price: typeof base | null = base;
  if (heavy.length > 0) {
    let priced: Priced;
    try {
      // the weight line depends on the weights alone: the options and the surcharge of the order stay in the base lines
      priced = await pricing.priceAt({
        service: o.service,
        parcelType: parcels[0]!.size,
        parcels: weightsG.map((g) => ({ weight_g: Math.min(g, MAX_PARCEL_WEIGHT_G) })),
        fragile: false,
        packaging: false,
        departureZoneId: o.departure_zone_id ?? o.arrival_zone_id,
        arrivalZoneId: o.arrival_zone_id,
        heldSurchargeMillimes: 0,
      });
    } catch (error) {
      // the grid no longer prices this service: there is no price, the weight is stored all the same
      if (error instanceof ApiError && error.code === "RULE_REFUSED") return;
      throw error;
    }
    price = priceWithWeightLine(
      base,
      priced.lines.find((l) => l.kind === "weight"),
    );
  }
  if (!price) return;
  const ids = sql.join(
    askedIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  await tx.execute(
    sql`select core.apply_weight_price(${orderId}::uuid, ${price.totalMillimes}::bigint, ${JSON.stringify(price.lines)}::jsonb,
          array[${ids}]::uuid[], ${JSON.stringify(Object.fromEntries(heavy))}::jsonb, ${at.toISOString()}::timestamptz)`,
  );
}
