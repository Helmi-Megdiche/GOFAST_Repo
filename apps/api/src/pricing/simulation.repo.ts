import type { ParcelTypeCode, ServiceCode } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgCode } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { termsOf, type PricingRepo } from "./pricing.repo.ts";
import type { AppliedSurchargeOut } from "./pricing.service.ts";
import type { GridContent, SimulationData, SimulationPort } from "./simulation.service.ts";

type Raw = Record<string, unknown>;

/** XB5 (BO-14): the reads of a price simulation, under the actor, in a transaction that the database keeps read only. */
export class SimulationRepo implements SimulationPort {
  constructor(
    private readonly db: Db,
    private readonly pricing: Pick<PricingRepo, "settingsRow">,
  ) {}

  async read(actor: Actor, q: Parameters<SimulationPort["read"]>[1]): Promise<SimulationData> {
    const at = sql`${q.at.toISOString()}::timestamptz`;
    try {
      return await this.db.withActor(actor, async (tx) => {
        await tx.execute(sql`set transaction read only`);
        const rows = async (query: ReturnType<typeof sql>) =>
          (await tx.execute(query)).rows as Raw[];

        let company: string | null = null;
        if (q.contractId !== null) {
          const [k] = await rows(
            sql`select company_id, status from core.contracts where id = ${q.contractId}::uuid`,
          );
          if (!k) throw new ApiError("NOT_FOUND");
          if (k.status === "ended")
            throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "contractEnded" }]);
          company = k.company_id as string;
        }
        const zones = new Set(
          (await rows(sql`select id from core.zones`)).map((z) => z.id as string),
        );
        const unknown = q.zoneIds.findIndex((id) => id !== null && !zones.has(id.toLowerCase()));
        if (unknown >= 0)
          throw new ApiError("RULE_REFUSED", [
            { name: `prices.${unknown}.zone_id`, reason: "unknownZone" },
          ]);

        // R206, as `core.price_grid_at` (0083): the grid of the running contract of a company, else the general one.
        const own = (
          await rows(
            sql`select k.company_id, core.price_scope_current(k.id, ${at}) as list_id
                  from (select distinct on (c.company_id) c.company_id, c.id from core.contracts c
                         where c.approved_at <= ${at} and (c.ended_at is null or c.ended_at > ${at})
                         order by c.company_id, c.approved_at desc) k`,
          )
        ).filter((k) => k.list_id !== null);
        const [grid] = await rows(
          sql`select core.price_list_content(coalesce(
                ${(own.find((k) => k.company_id === company)?.list_id as string | undefined) ?? null}::uuid,
                core.price_scope_current(null, ${at}))) as content`,
        );
        const except = company === null ? own.map((k) => k.company_id as string) : [];
        const orders = await rows(
          sql`select o.*, t.kind, t.percent, t.amount_millimes, t.max_discount_millimes
                from core.orders_to_simulate(${q.from}::date, ${q.to}::date, ${company}::uuid, ${`{${except.join(",")}}`}::uuid[]) o
                left join lateral core.promo_terms(o.promo_code_id) t on true
               order by o.created_at desc, o.id desc`,
        );
        return {
          settings: await this.pricing.settingsRow(tx),
          activeServices: (await rows(sql`select code from core.services where active`)).map(
            (s) => s.code as ServiceCode,
          ),
          current: (grid?.content as GridContent | null | undefined) ?? null,
          orders: orders.map((o) => ({
            id: (o.id as string | null) ?? null,
            trackingNumber: (o.tracking_number as string | null) ?? null,
            createdAt: new Date(o.created_at as string | Date),
            service: o.service as ServiceCode,
            departureZoneId: (o.departure_zone_id as string | null) ?? null,
            arrivalZoneId: (o.arrival_zone_id as string | null) ?? null,
            fragile: Boolean(o.fragile),
            packaging: Boolean(o.packaging),
            surcharges: o.surcharges as AppliedSurchargeOut[],
            promo: o.promo_code_id ? termsOf(o) : null,
            parcelType: (o.parcel_type as ParcelTypeCode | null) ?? null,
            weightsG: (o.weights as number[] | null) ?? [],
          })),
        };
      });
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }
}
