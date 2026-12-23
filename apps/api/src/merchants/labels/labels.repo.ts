import { sql } from "drizzle-orm";
import type { Db } from "../../db/index.ts";
import type { Actor } from "../../http/session.ts";
import type { LabelsPort } from "./labels.service.ts";
import type { LabelOrder } from "./model.ts";

type Raw = Record<string, unknown>;

/** PRO-06: one read under the actor (RLS). A merchant's company is in the where clause too; staff have none (`companyId` null). */
export class LabelsRepo implements LabelsPort {
  constructor(private readonly db: Db) {}

  async orders(
    actor: Actor,
    companyId: string | null,
    ids: readonly string[],
  ): Promise<LabelOrder[]> {
    const list = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const own = companyId === null ? sql`` : sql` and o.owner_company_id = ${companyId}::uuid`;
    const rows = await this.db.withActor(actor, async (tx) => {
      const found = await tx.execute(sql`
        select o.id, o.created_at, r.name, r.phone_e164, ra.line, ra.landmark,
               z.name as city_fr, z.name_ar as city_ar, z.name_en as city_en, p.id as parcel_id, p.barcode, p.status
          from core.orders o
          left join core.recipients r on r.id = o.recipient_id
          left join core.addresses ra on ra.id = r.address_id
          left join core.zones z on z.id = coalesce(o.arrival_zone_id, ra.zone_id)
          left join core.parcels p on p.order_id = o.id
         where o.id in (${list})${own}
         order by o.id, p.position nulls last, p.created_at, p.id`);
      return found.rows as Raw[];
    });
    const orders = new Map<string, LabelOrder>();
    for (const row of rows) {
      const id = row.id as string;
      const text = (column: string) => (row[column] as string | null) ?? null;
      let order = orders.get(id);
      if (!order) {
        const fr = text("city_fr");
        order = {
          id,
          createdAt: new Date(row.created_at as string | Date),
          recipient: text("name"),
          phone: text("phone_e164"),
          address: text("line"),
          landmark: text("landmark"),
          // A zone with no name in a language prints its French one.
          city: fr === null ? null : { fr, ar: text("city_ar") ?? fr, en: text("city_en") ?? fr },
          parcels: [],
        };
        orders.set(id, order);
      }
      if (row.parcel_id !== null)
        order.parcels.push({
          id: row.parcel_id as string,
          barcode: text("barcode"),
          status: row.status as string,
        });
    }
    return [...orders.values()];
  }
}
