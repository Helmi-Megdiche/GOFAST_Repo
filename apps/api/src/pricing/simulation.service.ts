import type { components } from "@fastgo/contract";
import type { ParcelTypeCode, PromoTerms, ServiceCode } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { refusalsOf } from "../price-lists/price-lists.service.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  totalOf,
  type AppliedSurchargeOut,
  type PriceList,
  type PricingService,
  type Settings,
} from "./pricing.service.ts";

// XB5 (BO-14, GES-01, R204, R206): what past orders would cost on another grid. The price is the one of a quote (`PricingService.priceOn`), on both
// grids; this class only picks the orders to compare and adds up. Nothing is written.

type Schemas = components["schemas"];
export type SimulationIn = Schemas["PriceSimulationRequest"];
export type SimulationOut = Schemas["PriceSimulation"];
type ItemOut = Schemas["PriceSimulationOrder"];
/** The prices and the fees of a grid, whether it is stored or not. */
export type GridContent = {
  prices: Schemas["PriceListLine"][];
  fees: Schemas["PriceListFees"] | null;
};

/** What the price of a past order depends on. A null is a value the order does not have (made before the API). */
export type PastOrder = {
  /** Null, with the tracking number: the caller does not read orders (DR03). */
  id: string | null;
  trackingNumber: string | null;
  createdAt: Date;
  service: ServiceCode;
  departureZoneId: string | null;
  arrivalZoneId: string | null;
  fragile: boolean;
  packaging: boolean;
  surcharges: AppliedSurchargeOut[];
  promo: PromoTerms | null;
  parcelType: ParcelTypeCode | null;
  weightsG: number[];
};
export type SimulationData = {
  settings: Settings;
  activeServices: ServiceCode[];
  /** The grid that prices these orders today; null: none is in force. */
  current: GridContent | null;
  orders: PastOrder[];
};
export interface SimulationPort {
  /** Reads in one read-only transaction. Refuses an unknown contract (404), an ended one (409) and an unknown zone (422). */
  read(
    actor: Actor,
    q: {
      at: Date;
      from: string;
      to: string;
      contractId: string | null;
      zoneIds: (string | null)[];
    },
  ): Promise<SimulationData>;
}

const DAY_MS = 86_400_000;
const tunisDay = (at: Date): string => at.toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" });

/**
 * The rows of a grid for an arrival zone, as `core.price_list_rows` (0083) gives them for a stored grid: the active services, and the line of the zone
 * beats the line for every zone as a whole, its packaging included.
 */
export function gridAt(
  grid: GridContent,
  zoneId: string,
  active: readonly ServiceCode[],
  at: Date,
): PriceList {
  const fees = grid.fees;
  return {
    id: null,
    fees: {
      distanceMillimes: fees?.distance_millimes ?? null,
      weightIncludedG: fees?.weight_included_g ?? null,
      weightPerKgMillimes: fees?.weight_per_kg_millimes ?? null,
      fragileFeeMillimes: fees?.fragile_millimes ?? null,
    },
    rows: active.flatMap((serviceCode) => {
      const lines = grid.prices.filter((l) => l.service === serviceCode);
      const line =
        lines.find((l) => l.zone_id?.toLowerCase() === zoneId) ??
        lines.find((l) => l.zone_id === null);
      if (!line) return [];
      const row = { serviceCode, zoneId: line.zone_id, validFrom: at };
      return [
        { ...row, withPackaging: false, millimes: line.base_millimes },
        { ...row, withPackaging: true, millimes: line.packaging_millimes },
      ];
    }),
  };
}

export class SimulationService {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      port: SimulationPort;
      pricing: Pick<PricingService, "priceOn">;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  async simulate(actor: Actor, body: SimulationIn): Promise<SimulationOut> {
    const refused = refusalsOf(body);
    if (refused.length > 0) throw new ApiError("VALIDATION_FAILED", refused);
    const at = this.now();
    const to = tunisDay(at);
    const from = tunisDay(new Date(at.getTime() - (PROVISIONAL.priceSimulationDays - 1) * DAY_MS));
    const data = await this.d.port.read(actor, {
      at,
      from,
      to,
      contractId: body.contract_id ?? null,
      zoneIds: body.prices.map((l) => l.zone_id),
    });

    const pricer = (grid: GridContent | null) => {
      const perZone = new Map<string, PriceList>();
      return (o: PastOrder): number | null => {
        if (!grid || !o.departureZoneId || !o.arrivalZoneId || !o.parcelType) return null;
        let list = perZone.get(o.arrivalZoneId);
        if (!list) {
          list = gridAt(grid, o.arrivalZoneId, data.activeServices, at);
          perZone.set(o.arrivalZoneId, list);
        }
        try {
          return this.d.pricing.priceOn(
            data.settings,
            {
              service: o.service,
              parcelType: o.parcelType,
              parcels: o.weightsG.map((weight_g) => ({ weight_g })),
              fragile: o.fragile,
              packaging: o.packaging,
              departureZoneId: o.departureZoneId,
              arrivalZoneId: o.arrivalZoneId,
              heldSurchargeMillimes: totalOf(o.surcharges),
              promo: o.promo,
            },
            list,
          ).totalMillimes;
        } catch (error) {
          // The rule refuses a price it does not have (`priceUnavailable`): the grid does not sell this order.
          if (error instanceof ApiError && error.code === "RULE_REFUSED") return null;
          // The domain refuses an order whose data no quote accepts today (a weight, a count): it is left out, the others are compared.
          if (error instanceof RangeError) return null;
          throw error;
        }
      };
    };
    const [currentPrice, newPrice] = [
      pricer(data.current),
      pricer({ prices: body.prices, fees: body.fees ?? null }),
    ];

    const out = {
      orders: 0,
      raised: 0,
      lowered: 0,
      unchanged: 0,
      current_millimes: 0,
      simulated_millimes: 0,
      difference_millimes: 0,
      not_offered: { orders: 0, current_millimes: 0 },
      left_out: 0,
    };
    const services = new Map<ServiceCode, SimulationOut["services"][number]>();
    const items: ItemOut[] = [];
    for (const o of data.orders) {
      const current = currentPrice(o);
      if (current === null) {
        out.left_out += 1;
        continue;
      }
      const simulated = newPrice(o);
      const difference = simulated === null ? null : simulated - current;
      if (o.id !== null && o.trackingNumber !== null)
        items.push({
          id: o.id,
          tracking_number: o.trackingNumber,
          created_at: o.createdAt.toISOString(),
          service: o.service,
          current_millimes: current,
          simulated_millimes: simulated,
          difference_millimes: difference,
        });
      if (simulated === null || difference === null) {
        out.not_offered.orders += 1;
        out.not_offered.current_millimes += current;
        continue;
      }
      const of = services.get(o.service) ?? {
        service: o.service,
        orders: 0,
        current_millimes: 0,
        simulated_millimes: 0,
        difference_millimes: 0,
      };
      services.set(o.service, of);
      for (const sum of [out, of]) {
        sum.orders += 1;
        sum.current_millimes += current;
        sum.simulated_millimes += simulated;
        sum.difference_millimes += difference;
      }
      out[difference > 0 ? "raised" : difference < 0 ? "lowered" : "unchanged"] += 1;
    }

    // The port gives the newest first and the sort is stable, so equal differences stay in that order.
    const weight = (i: ItemOut) =>
      i.difference_millimes === null ? Infinity : Math.abs(i.difference_millimes);
    const readsOrders = actor.role !== "management";
    return {
      from,
      to,
      ...out,
      services: [...services.values()].sort((a, b) => a.service.localeCompare(b.service)),
      items: readsOrders
        ? items
            .sort((a, b) => (weight(a) === weight(b) ? 0 : weight(b) - weight(a)))
            .slice(0, PROVISIONAL.priceSimulationItems)
        : null,
    };
  }
}
